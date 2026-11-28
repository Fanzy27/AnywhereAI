import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DraftEmitter } from '../../node/src/adapters/emitter.ts'
// @ts-expect-error production runtime is plain ESM
import { createDshAdapter, formatVaultValidationFeedback } from '../runtime/adapter.mjs'
import type { SessionEventDraft } from '@anywhereai/protocol'
test('multi native sessions are routed independently; answer and child events preserve session identity',async()=>{
  let observer:(m:unknown)=>void=()=>{}
  const calls:Array<{method:string;params:any}>=[]
  const channel={ready:Promise.resolve({}),onMessage(cb:(m:unknown)=>void){observer=cb;return()=>{}},async request(method:string,params:any){calls.push({method,params});if(method==='open')return{engineRef:'native:'+params.platformSessionId};if(method==='state')return{questions:{},work:{approvals:[]}};return true},async dispose(){}}
  const a=createDshAdapter({channel,DraftEmitter,role:'agent'})
  const x=await a.open({sessionId:'s1',cwd:'/tmp/x'}),y=await a.open({sessionId:'s2',cwd:'/tmp/y'})
  const ex:SessionEventDraft[]=[],ey:SessionEventDraft[]=[]
  x.onEvent((e:SessionEventDraft)=>ex.push(e));y.onEvent((e:SessionEventDraft)=>ey.push(e))
  observer({type:'session-event',id:'native:s1',event:{type:'turn/start',seq:1}})
  observer({type:'request-open',id:'native:s1',request:{kind:'app_request',requestId:'q1',type:'dsh/ask_user',requestKind:'question',persistent:true,questions:[{id:'q1',text:'choose',options:[]}]}})
  assert.equal(x.pendingRequests(),1);assert.equal(y.pendingRequests(),0)
  assert.equal(await x.answer('q1',{answers:{q1:'yes'}}),true)
  assert.equal(await x.answer('q1',{answers:{q1:'yes'}}),false)
  assert.equal(calls.filter(c=>c.method==='answer').length,1)
  observer({type:'subagent-start',id:'native:s1',childId:'child1',runId:'run1',info:{}})
  observer({type:'session-event',id:'child1',event:{type:'tool/call',seq:1,data:{callId:'tool1',name:'read',arguments:'{}'}}})
  assert.deepEqual(ex.find(e=>e.kind==='tool_call_started')?.agentPath,['child1'])
  assert.equal(ey.length,0)
  observer({type:'subagent-end',id:'native:s1',childId:'child1',runId:'run1',info:{stopReason:'completed',lastAssistantMessage:[{type:'text',text:'Done'}]}})
  assert.equal(x.activeTasks(),0);assert.equal(ex.find(e=>e.kind==='task_ended')?.kind,'task_ended')
  await a.dispose()
})
test('catalogue and in-place model/effort switch come from the DSH host (real provider list)',async()=>{
  const calls:Array<{method:string;params:any}>=[]
  const channel={ready:Promise.resolve({}),onMessage(){return()=>{}},async request(method:string,params:any){
    calls.push({method,params})
    if(method==='open')return{engineRef:'native:chief'}
    if(method==='models')return{models:[{id:'deepseek-flash',name:'DeepSeek-V4.1-Flash',efforts:[{id:'low',name:'Low'},{id:'high',name:'High'},{id:'max',name:'Max'}],defaultEffort:'high'},{id:'deepseek-v4-pro',name:'DeepSeek-V4-Pro',efforts:[{id:'low'},{id:'high'}]}],model:'deepseek-flash',effort:'high',canSwitch:true,source:'runtime'}
    if(method==='configure')return{model:params.model,effort:params.effort}
    return{questions:{},work:{approvals:[]}}
  },async dispose(){}}
  const a=createDshAdapter({channel,DraftEmitter,role:'chief',model:'deepseek-flash'})
  const cat=await a.catalog!()
  assert.deepEqual(cat.models.map((m:{id:string})=>m.id),['deepseek-flash','deepseek-v4-pro'],'the host catalogue is the real provider list')
  assert.deepEqual((cat.models[0] as any).efforts.map((e:any)=>e.id),['low','high','max'])
  assert.equal((cat.models[0] as any).defaultEffort,'high')
  assert.equal(cat.effort,'high')
  const s=await a.open({sessionId:'chief',cwd:'/tmp/c',model:'deepseek-v4-pro',effort:'low'})
  const openCall=calls.find(c=>c.method==='open')!
  assert.equal(openCall.params.model,'deepseek-v4-pro','open forwards the chosen model')
  assert.equal(openCall.params.effort,'low','open forwards the chosen thinking level')
  const drafts:SessionEventDraft[]=[];s.onEvent((e:SessionEventDraft)=>drafts.push(e))
  await s.prompt('00000000-0000-4000-8000-0000000000f1','hello')
  assert.equal(drafts.find(e=>e.kind==='effort')?.kind,'effort')
  await a.configure!({sessionId:'chief',model:'deepseek-flash',effort:'max'})
  const conf=calls.find(c=>c.method==='configure')!
  assert.equal(conf.params.platformSessionId,'chief')
  assert.equal(conf.params.model,'deepseek-flash')
  assert.equal(conf.params.effort,'max')
  await a.dispose()
})

test('all adapter child lifecycle emissions are valid protocol bodies',async()=>{
 const {EVENT_BODY_SCHEMAS}=await import('@anywhereai/protocol')
 let cb:(m:any)=>void=()=>{}
 const channel={ready:Promise.resolve(),onMessage(fn:(m:any)=>void){cb=fn;return()=>{}},async request(method:string,p:any){return method==='open'?{engineRef:'parent'}:{questions:{},work:{approvals:[]}}},async dispose(){}}
 const a=createDshAdapter({channel,DraftEmitter});const s=await a.open({sessionId:'p',cwd:'/tmp/p'});const drafts:SessionEventDraft[]=[];s.onEvent((e:SessionEventDraft)=>drafts.push(e))
 cb({type:'subagent-start',id:'parent',childId:'child',runId:'run',info:{}})
 cb({type:'subagent-end',id:'parent',childId:'child',runId:'run',info:{stopReason:'completed'}})
 for(const e of drafts)assert.ok(EVENT_BODY_SCHEMAS.some(schema=>schema.safeParse(e).success),JSON.stringify(e))
 await a.dispose()
})
test('DS-Bot created workers route early native events into the parent agent group',async()=>{
 let cb:(m:any)=>void=()=>{}
 const channel={ready:Promise.resolve(),onMessage(fn:(m:any)=>void){cb=fn;return()=>{}},async request(method:string){return method==='open'?{engineRef:'chief-native'}:{questions:{},work:{approvals:[]}}},async dispose(){}}
 const a=createDshAdapter({channel,DraftEmitter});const s=await a.open({sessionId:'chief',cwd:'/tmp/p'});const ds:SessionEventDraft[]=[];s.onEvent((e:SessionEventDraft)=>ds.push(e))
 cb({type:'session-event',id:'worker-native',event:{type:'turn/start',seq:1,data:{turn:4}}})
 cb({type:'runtime-state',state:{bots:[{id:'chief-bot',sessionId:'chief-native'},{id:'worker-bot',sessionId:'worker-native',createdBy:'chief-bot',name:'Worker'}]}})
 cb({type:'session-event',id:'worker-native',event:{type:'assistant/message',seq:2,data:{message:{content:[{type:'text',text:'worker done'}]}}}})
 cb({type:'session-event',id:'worker-native',event:{type:'turn/end',seq:3,data:{turn:4,reason:{kind:'completed'}}}})
 assert.equal(ds.find(e=>e.kind==='text_delta')?.agentPath[0],'worker-bot')
 assert.equal(s.activeTasks(),0)
 const taskStart=ds.find(e=>e.kind==='task_started') as any,taskEnd=ds.find(e=>e.kind==='task_ended') as any
 assert.equal(taskStart.taskId,taskEnd.taskId)
 await a.dispose()
})

test('native events before platform observer attachment are replayed once after binding',async()=>{
 let cb:(m:any)=>void=()=>{}
 const channel={ready:Promise.resolve(),onMessage(fn:(m:any)=>void){cb=fn;return()=>{}},async request(method:string){if(method==='open'){cb({type:'session-event',id:'early-native',event:{type:'turn/start',seq:1,data:{}}});cb({type:'session-event',id:'early-native',event:{type:'assistant/message',seq:2,data:{message:{content:[{type:'text',text:'early reply'}]}}}});cb({type:'session-event',id:'early-native',event:{type:'turn/end',seq:3,data:{reason:{kind:'completed'}}}});return{engineRef:'early-native'}}return{questions:{},work:{approvals:[]}}},async dispose(){}}
 const a=createDshAdapter({channel,DraftEmitter}),s=await a.open({sessionId:'early-platform',cwd:'/tmp/p'}),drafts:SessionEventDraft[]=[]
 s.onEvent((d:SessionEventDraft)=>drafts.push(d))
 assert.equal(drafts.filter(d=>d.kind==='text_delta').map(d=>(d as {text:string}).text).join(''),'early reply')
 assert.equal(drafts.filter(d=>d.kind==='turn_ended').length,1)
 const second:SessionEventDraft[]=[];s.onEvent((d:SessionEventDraft)=>second.push(d));assert.equal(second.filter(d=>d.kind==='text_delta').length,0)
 await a.dispose()
})

test('native child catalog links early frames; later start produces exactly one lifecycle',async()=>{
 let cb:(m:any)=>void=()=>{}
 const channel={ready:Promise.resolve(),onMessage(fn:(m:any)=>void){cb=fn;return()=>{}},async request(method:string){return method==='open'?{engineRef:'parent'}:{nativeRequests:[]}},async dispose(){}}
 const a=createDshAdapter({channel,DraftEmitter,role:'agent'}),s=await a.open({sessionId:'root',cwd:'/tmp/p'}),drafts:SessionEventDraft[]=[]
 s.onEvent((d:SessionEventDraft)=>drafts.push(d))
 cb({type:'session-event',id:'child',event:{type:'assistant/message',seq:1,data:{message:{content:[{type:'text',text:'early child'}]}}}})
 cb({type:'subagent-linked',id:'parent',childId:'child',info:{label:'Child'}})
 cb({type:'subagent-start',id:'parent',childId:'child',runId:'one-run',info:{}})
 cb({type:'subagent-end',id:'parent',childId:'child',runId:'one-run',info:{stopReason:'completed'}})
 assert.equal(drafts.filter(d=>d.kind==='task_started').length,1);assert.equal(drafts.filter(d=>d.kind==='task_ended').length,1)
 assert.equal(drafts.filter(d=>d.kind==='session_linked').length,1)
 assert.equal(drafts.find(d=>d.kind==='text_delta')?.agentPath[0],'child')
 assert.equal(s.activeTasks(),0);await a.dispose()
})
test('DSH catalogue uses the configured provider models; open passes model/effort/title to the host',async()=>{
  let cb:(m:any)=>void=()=>{}
  const calls:Array<{method:string;params:any}>=[]
  const channel={ready:Promise.resolve(),onMessage(fn:(m:any)=>void){cb=fn;return()=>{}},async request(method:string,params:any){calls.push({method,params});return method==='open'?{engineRef:'native-s'}:{nativeRequests:[]}},async dispose(){}}
  const a=createDshAdapter({channel,DraftEmitter,model:'deepseek-flash',catalog:{models:[{id:'deepseek-flash',name:'DeepSeek Flash'},{id:'deepseek-pro',name:'DeepSeek Pro'}]}})
  const cat=await a.catalog!()
  assert.equal(cat.source,'runtime'); assert.deepEqual(cat.models.map((m:{id:string})=>m.id),['deepseek-flash','deepseek-pro']); assert.equal(cat.model,'deepseek-flash')
  await a.open({sessionId:'s',cwd:'/tmp/p',model:'deepseek-pro',effort:'high',title:'Named'})
  const open=calls.find(c=>c.method==='open')!
  assert.equal(open.params.model,'deepseek-pro'); assert.equal(open.params.effort,'high'); assert.equal(open.params.title,'Named')
  assert.equal((await a.catalog!()).model,'deepseek-pro')
  await a.dispose()
})
test('a server Bot adapter pins its Bot id on open/catalogue/configure',async()=>{
  const calls:Array<{method:string;params:any}>=[]
  const channel={ready:Promise.resolve(),onMessage(){return()=>{}},async request(method:string,params:any){
    calls.push({method,params})
    if(method==='open')return{engineRef:'native:bot-7'}
    if(method==='models')return{models:[{id:'deepseek-flash',name:'Flash'}],model:'deepseek-flash',canSwitch:true}
    if(method==='configure')return{model:params.model}
    return{questions:{},work:{approvals:[]}}
  },async dispose(){}}
  const a=createDshAdapter({channel,DraftEmitter,role:'chief',model:'deepseek-flash',fixedBotId:'bot-7'})
  const s=await a.open({sessionId:'platform-bot',cwd:'/tmp/bot'})
  assert.equal(calls.find(c=>c.method==='open')!.params.botId,'bot-7','open binds the exact Bot the adapter serves')
  const cat=await a.catalog!()
  assert.equal(calls.find(c=>c.method==='models')!.params.botId,'bot-7','the catalogue is that Bot\'s own model/effort')
  assert.equal(cat.model,'deepseek-flash')
  await a.configure!({sessionId:'platform-bot',model:'deepseek-v4-pro',effort:'max'})
  const conf=calls.find(c=>c.method==='configure')!
  assert.equal(conf.params.botId,'bot-7'); assert.equal(conf.params.model,'deepseek-v4-pro'); assert.equal(conf.params.effort,'max')
  assert.equal(s.engineRef!(),'native:bot-7')
  await a.dispose()
})
test('an adapter without fixedBotId keeps the chief/binding semantics (no botId param)',async()=>{
  const calls:Array<{method:string;params:any}>=[]
  const channel={ready:Promise.resolve(),onMessage(){return()=>{}},async request(method:string,params:any){calls.push({method,params});return method==='open'?{engineRef:'native:chief'}:{models:[{id:'m'}],canSwitch:true}},async dispose(){}}
  const a=createDshAdapter({channel,DraftEmitter,model:'m'})
  await a.open({sessionId:'chief',cwd:'/tmp/c'})
  await a.catalog!()
  await a.configure!({sessionId:'chief',model:'m'})
  for(const method of ['open','models','configure'])assert.equal('botId' in calls.find(c=>c.method===method)!.params,false,method)
  await a.dispose()
})

test('vault validation failure injects structured feedback back to the session (capped per turn) and resets on next user prompt', async () => {
  let observer: (m: unknown) => void = () => {}
  const calls: Array<{ method: string; params: any }> = []
  const channel = {
    ready: Promise.resolve({}),
    onMessage(cb: (m: unknown) => void) { observer = cb; return () => {} },
    async request(method: string, params: any) {
      calls.push({ method, params })
      if (method === 'open') return { engineRef: 'native:chief' }
      if (method === 'state') return { questions: {}, work: { approvals: [] } }
      return { injected: true }
    },
    async dispose() {},
  }
  const observeVault = async () => ({
    results: [
      { ok: false, path: 'projects/alpha', code: 'E_VALIDATION', issues: [{ line: 3, message: '缺少目标章节', expected: '## 目标', fix: '添加 ## 目标 章节' }] },
      { ok: false, path: 'system/home', code: 'E_CORE_LOCKED' },
    ],
  })
  const a = createDshAdapter({ channel, DraftEmitter, role: 'chief', observeVault })
  const s = await a.open({ sessionId: 'chief-1', cwd: '/tmp/v' })
  const drafts: SessionEventDraft[] = []
  s.onEvent((e: SessionEventDraft) => drafts.push(e))

  const trigger = async () => {
    observer({ type: 'vault-observation', id: 'native:chief', reads: [], writes: [{ path: 'projects/alpha', body: '# x' }] })
    await new Promise((r) => setTimeout(r, 15))
  }
  await trigger()
  await trigger()
  await trigger() // 3rd consecutive failure in same turn should not spam another auto-feedback

  const feedbacks = calls.filter((c) => c.method === 'vault-feedback')
  assert.equal(feedbacks.length, 2, 'auto-feedback is capped at 2 injections per turn')
  assert.match(feedbacks[0]!.params.text, /projects\/alpha/)
  assert.match(feedbacks[0]!.params.text, /第 3 行/)
  assert.match(feedbacks[0]!.params.text, /添加 ## 目标 章节/)
  assert.match(feedbacks[0]!.params.text, /system\/home/)
  assert.match(feedbacks[0]!.params.text, /受保护/)
  assert.ok(drafts.some((d) => d.kind === 'notice' && (d as any).code === 'E_DSH_DOC_VALIDATION'))

  // A new user prompt resets the per-turn feedback cap.
  await s.prompt('00000000-0000-4000-8000-0000000000a1', 'try again')
  await trigger()
  assert.equal(calls.filter((c) => c.method === 'vault-feedback').length, 3)

  assert.equal(formatVaultValidationFeedback([{ ok: true, path: 'notes/a' }]), undefined)
  await a.dispose()
})

test('formatVaultValidationFeedback unpacks real Core nested CommitFail payloads (never prints path=unknown)', () => {
  const coreFail = [
    {
      ok: false,
      code: 'E_DOC_INVALID',
      issues: [
        {
          path: 'projects/data-efficient-rl',
          issues: [
            {
              code: 'E_SECTION_MISSING',
              line: 31,
              params: { zh: '近期日志', en: 'Recent log', type: 'project' },
              expected: 'required section heading `## 近期日志` (or `## Recent log`) for `type: project`',
              fix: 'add `## 近期日志` (or `## Recent log`) section to this `project` document',
            },
          ],
        },
      ],
    },
    {
      ok: false,
      code: 'E_GUIDE_UNREAD',
      issues: [
        {
          path: 'projects/data-efficient-rl',
          issues: [
            {
              code: 'E_GUIDE_UNREAD',
              line: 1,
              params: { guides: 'AGENTS.md, projects/AGENTS.md' },
              expected: 'read every AGENTS.md on the chain',
              fix: 'read AGENTS.md and projects/AGENTS.md first',
            },
          ],
        },
      ],
    },
  ]
  const text = formatVaultValidationFeedback(coreFail)!
  assert.ok(!text.includes('文档：unknown'), 'must never fall back to unknown when Core returns nested issues')
  assert.match(text, /projects\/data-efficient-rl/)
  assert.match(text, /第 31 行/)
  assert.match(text, /E_SECTION_MISSING/)
  assert.match(text, /近期日志/)
  assert.match(text, /AGENTS\.md、projects\/AGENTS\.md/)
})

test('synchronous vault-observation with requestId replies over channel.send without firing duplicate follow-up turns', async () => {
  let observer: (m: unknown) => void = () => {}
  const sent: any[] = []
  const calls: Array<{ method: string; params: any }> = []
  const channel = {
    ready: Promise.resolve({}),
    onMessage(cb: (m: unknown) => void) { observer = cb; return () => {} },
    send(msg: any) { sent.push(msg); return true },
    async request(method: string, params: any) {
      calls.push({ method, params })
      if (method === 'open') return { engineRef: 'native:chief' }
      if (method === 'state') return { questions: {}, work: { approvals: [] } }
      return { injected: true }
    },
    async dispose() {},
  }
  const observeVault = async () => ({
    results: [
      {
        ok: false,
        code: 'E_DOC_INVALID',
        issues: [{ path: 'projects/rl', issues: [{ code: 'E_SECTION_MISSING', line: 20, expected: '## 近期日志', fix: 'add ## 近期日志' }] }],
      },
    ],
  })
  const a = createDshAdapter({ channel, DraftEmitter, role: 'chief', observeVault })
  const s = await a.open({ sessionId: 'chief-sync', cwd: '/tmp/v' })
  const drafts: SessionEventDraft[] = []
  s.onEvent((e: SessionEventDraft) => drafts.push(e))

  observer({ type: 'vault-observation', requestId: 'req-1', id: 'native:chief', reads: [], writes: [{ path: 'projects/rl', body: '# x' }] })
  await new Promise((r) => setTimeout(r, 15))

  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'vault-observation-result')
  assert.equal(sent[0].requestId, 'req-1')
  assert.equal(sent[0].ok, false)
  assert.deepEqual(sent[0].paths, ['projects/rl'])
  assert.match(sent[0].feedback, /projects\/rl/)
  assert.match(sent[0].feedback, /近期日志/)
  assert.equal(calls.filter((c) => c.method === 'vault-feedback').length, 0, 'synchronous validation must not inject a second-turn followup')
  assert.equal(drafts.filter((d) => d.kind === 'notice' && (d as any).code === 'E_DSH_DOC_VALIDATION').length, 0, 'synchronous in-turn retry must not flash red banner')
  await a.dispose()
})

test('a worker open forwards worker:true to the DSH host; every other open stays unchanged', async () => {
  const calls: Array<{ method: string; params: any }> = []
  const channel = {
    ready: Promise.resolve({}), onMessage() { return () => {} },
    async request(method: string, params: any) { calls.push({ method, params }); if (method === 'open') return { engineRef: 'native:' + params.platformSessionId }; return true },
    async dispose() {},
  }
  const a = createDshAdapter({ channel, DraftEmitter, role: 'chief' })
  await a.open({ sessionId: 'worker-1', cwd: '/tmp/w', worker: true })
  await a.open({ sessionId: 'plain-1', cwd: '/tmp/p' })
  const opens = calls.filter((c) => c.method === 'open')
  assert.equal(opens[0]!.params.worker, true, 'the worker flag reaches the host (it creates the isolated native session)')
  assert.equal('worker' in opens[1]!.params, false, 'a normal open carries no worker flag')
  await a.dispose()
})
