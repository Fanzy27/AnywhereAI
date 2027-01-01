import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DraftEmitter } from '../../node/src/adapters/emitter.ts'
// @ts-expect-error production runtime is plain ESM
import { bufferUnroutedMessage, createDshAdapter, formatVaultValidationFeedback } from '../runtime/adapter.mjs'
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

  // Real Core E_GUIDE_UNREAD payload uses `params.paths` (see @anywhereai/docs guideIssue).
  const realGuideFail = [
    {
      ok: false,
      code: 'E_GUIDE_UNREAD',
      issues: [
        {
          path: 'inbox/tasks',
          issues: [
            {
              code: 'E_GUIDE_UNREAD',
              line: 1,
              params: { paths: 'AGENTS.md', doc: 'inbox/tasks' },
              expected: 'the AGENTS.md chain of "inbox/tasks" was read in this session before writing',
              fix: 'read AGENTS.md completely with native read first, then retry the write',
            },
          ],
        },
      ],
    },
  ]
  const realText = formatVaultValidationFeedback(realGuideFail)!
  assert.match(realText, /以下未读指南（如被截断必须读到末尾）：AGENTS\.md，/)
  assert.ok(!realText.includes('目标目录链上的 AGENTS.md'), 'must extract params.paths instead of falling back to generic wording')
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

test('DshAdapter exposes commands, skills, planMode capabilities, listCommands, executeCommand, and 1-arg configure', async () => {
  const { AgentCommandsResultSchema, SessionCommandsResultSchema, SessionCommandResultSchema, EVENT_BODY_SCHEMAS } = await import('@anywhereai/protocol')
  let observer: (m: any) => void = () => {}
  const calls: Array<{ method: string; params: any }> = []
  const channel = {
    ready: Promise.resolve({}),
    onMessage(cb: (m: any) => void) { observer = cb; return () => {} },
    async request(method: string, params: any) {
      calls.push({ method, params })
      if (method === 'open') {
        return { engineRef: 'native:' + params.platformSessionId, planMode: Boolean(params.planMode), modeId: params.planMode ? 'plan' : 'default' }
      }
      if (method === 'commands.list') {
        return {
          commands: [
            { name: 'plan', description: 'Enter or leave plan mode', argumentHint: '[off|message]', source: 'native', scope: 'builtin', acceptsAttachments: true, modeAction: 'plan' },
            { name: 'my-skill', description: 'Project skill', source: 'skill', scope: 'project' },
          ],
          modes: [{ id: 'default', label: 'Default' }, { id: 'plan', label: 'Plan' }],
          ...(params.platformSessionId ? { planMode: true, modeId: 'plan' } : {}),
        }
      }
      if (method === 'commands.execute') {
        if (params.command === 'plan' && params.args === 'queued-mid-turn') {
          // Simulate queued mid-turn: command/run + command/done arrive, plan/mode deferred until pre-step.
          observer({ type: 'session-event', id: 'native:s1', event: { type: 'command/run', seq: 1, data: { commandId: 'cmd-1', name: 'plan', args: 'queued-mid-turn', source: { kind: 'user' } } } })
          observer({ type: 'session-event', id: 'native:s1', event: { type: 'command/done', seq: 2, data: { commandId: 'cmd-1', kind: 'success', text: 'Entering plan mode (applies from the next step).' } } })
          return { ok: true, handled: true, command: 'plan', commandId: 'cmd-1', output: 'Entering plan mode (applies from the next step).', planMode: true, modeId: 'plan' }
        }
        return { ok: false, handled: true, command: params.command, error: '/goal is not available in Bot chats' }
      }
      if (method === 'configure') {
        return { planMode: Boolean(params.planMode), modeId: params.modeId ?? (params.planMode ? 'plan' : 'default') }
      }
      return { questions: {}, work: { approvals: [] } }
    },
    async dispose() {},
  }

  const a = createDshAdapter({ channel, DraftEmitter, role: 'chief', fixedBotId: 'bot-9' })
  const caps = a.capabilities()
  assert.equal(caps.commands, true)
  assert.equal(caps.skills, true)
  assert.equal(caps.planMode, true)
  assert.equal(caps.compact, true)
  assert.equal(caps.imagePrompts, true)

  const coldCmds = await a.listCommands!({ cwd: '/tmp/proj' })
  assert.equal(AgentCommandsResultSchema.safeParse(coldCmds).success, true)
  assert.equal(calls.find((c) => c.method === 'commands.list')!.params.botId, 'bot-9')
  assert.equal(calls.find((c) => c.method === 'commands.list')!.params.cwd, '/tmp/proj')

  const s = await a.open({ sessionId: 's1', cwd: '/tmp/proj', planMode: true, modeId: 'plan' })
  const drafts: SessionEventDraft[] = []
  s.onEvent((e: SessionEventDraft) => drafts.push(e))

  const openCall = calls.find((c) => c.method === 'open')!
  assert.equal(openCall.params.planMode, true)
  assert.equal(openCall.params.modeId, 'plan')
  assert.deepEqual(
    drafts.filter((d) => d.kind === 'mode_changed').map((d: any) => ({ planMode: d.planMode, modeId: d.modeId })),
    [{ planMode: true, modeId: 'plan' }],
  )

  const liveCmds = await s.listCommands!()
  assert.equal(SessionCommandsResultSchema.safeParse(liveCmds).success, true)
  assert.equal(liveCmds.planMode, true)

  // Configure off (1-arg signature preserved)
  await a.configure!({ sessionId: 's1', planMode: false, modeId: 'default', permissionMode: 'read' } as any)
  const confCall = calls.find((c) => c.method === 'configure')!
  assert.equal(confCall.params.platformSessionId, 's1')
  assert.equal(confCall.params.planMode, false)
  assert.equal(confCall.params.permissionMode, 'read')
  assert.equal(drafts.filter((d) => d.kind === 'mode_changed').length, 2)

  // Queued mid-turn /plan emits mode_changed once (even when delayed plan/mode { active: true } later fires)
  // and executeCommand() emits 0 command_result drafts so DeviceNode emits the single command_result.
  const execRes = await s.executeCommand!({ command: 'plan', args: 'queued-mid-turn' })
  assert.equal(SessionCommandResultSchema.safeParse(execRes).success, true)
  assert.equal(execRes.ok, true)
  assert.equal(execRes.planMode, true)
  assert.equal(drafts.filter((d) => d.kind === 'command_result').length, 0, 'executeCommand must not emit command_result (DeviceNode emits it)')
  assert.equal(drafts.filter((d) => d.kind === 'mode_changed').length, 3)

  // Delayed plan/mode { active: true } from queued mid-turn /plan at agent/pre-step must NOT duplicate mode_changed
  observer({ type: 'session-event', id: 'native:s1', event: { type: 'plan/mode', seq: 3, data: { active: true } } })
  assert.equal(drafts.filter((d) => d.kind === 'mode_changed').length, 3, 'delayed plan/mode with same active=true must be deduplicated')

  // Genuine subsequent transition (active: false from exit_plan_mode) STILL emits
  observer({ type: 'session-event', id: 'native:s1', event: { type: 'plan/mode', seq: 4, data: { active: false } } })
  assert.equal(drafts.filter((d) => d.kind === 'mode_changed').length, 4)
  const lastMode = drafts.filter((d) => d.kind === 'mode_changed').at(-1) as any
  assert.deepEqual(
    { kind: lastMode.kind, planMode: lastMode.planMode, modeId: lastMode.modeId },
    { kind: 'mode_changed', planMode: false, modeId: 'default' },
  )

  // Host-intercepted command without commandId returns error in SessionCommandResult without emitting duplicate command_result
  const blockedRes = await s.executeCommand!({ command: 'goal' })
  assert.equal(blockedRes.ok, false)
  assert.equal(blockedRes.handled, true)
  assert.match(blockedRes.error!, /not available in Bot chats/)
  assert.equal(drafts.filter((d) => d.kind === 'command_result').length, 0)

  // Unsolicited native command/done (when executeCommand is NOT active) still emits 1 command_result
  observer({ type: 'session-event', id: 'native:s1', event: { type: 'command/run', seq: 5, data: { commandId: 'native-cmd-1', name: 'compact', source: { kind: 'user' } } } })
  observer({ type: 'session-event', id: 'native:s1', event: { type: 'command/done', seq: 6, data: { commandId: 'native-cmd-1', kind: 'success', text: 'Compacted natively.' } } })
  assert.equal(drafts.filter((d) => d.kind === 'command_result').length, 1)

  for (const e of drafts) {
    assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
  }
  await a.dispose()
})

test('DshSession.prompt forwards attachments, strips local fields from user_message, and clears expectedInput on error or command', async () => {
  const { EVENT_BODY_SCHEMAS } = await import('@anywhereai/protocol')
  let observer: (m: any) => void = () => {}
  const calls: Array<{ method: string; params: any }> = []
  const channel = {
    ready: Promise.resolve({}),
    onMessage(cb: (m: any) => void) { observer = cb; return () => {} },
    async request(method: string, params: any) {
      calls.push({ method, params })
      if (method === 'open') return { engineRef: 'native:' + params.platformSessionId }
      if (method === 'send') {
        if (params.text === 'fail-now') throw new Error('E_NETWORK')
        if (params.text === '/compact') {
          observer({ type: 'session-event', id: 'native:s-att', event: { type: 'command/run', seq: 1, data: { commandId: 'c1', name: 'compact', source: { kind: 'user' } } } })
          observer({ type: 'session-event', id: 'native:s-att', event: { type: 'command/done', seq: 2, data: { commandId: 'c1', kind: 'success', text: 'Done' } } })
          return { handledAsCommand: true, ok: true, handled: true, command: 'compact', commandId: 'c1', output: 'Done' }
        }
        return { accepted: true }
      }
      return { questions: {}, work: { approvals: [] } }
    },
    async dispose() {},
  }

  const a = createDshAdapter({ channel, DraftEmitter, role: 'agent' })
  const s = await a.open({ sessionId: 's-att', cwd: '/tmp/p' })
  const drafts: SessionEventDraft[] = []
  s.onEvent((e: SessionEventDraft) => drafts.push(e))

  const localAtt = {
    id: 'att-1',
    name: 'diagram.png',
    kind: 'image' as const,
    mediaType: 'image/png',
    size: 2048,
    ref: '/api/v1/attachments/att-1',
    localPath: '/tmp/local/diagram.png',
    base64Image: 'iVBORw0KGgo=',
  }

  // 1. Failed send clears expectedInput so a later unrelated user/message does not steal inputId
  await assert.rejects(() => s.prompt('in-fail', 'fail-now', { kind: 'user' }, [localAtt]), /E_NETWORK/)
  observer({ type: 'session-event', id: 'native:s-att', event: { type: 'user/message', seq: 10, data: { id: 'm10', source: { kind: 'user' }, content: [{ type: 'text', text: 'fail-now' }] } } })
  const afterFail = drafts.find((d) => d.kind === 'user_message') as any
  assert.equal(afterFail?.inputId, undefined)
  assert.equal(afterFail?.evidence, 'conversation')

  // 2. handledAsCommand clears expectedInput cleanly
  await s.prompt('in-cmd', '/compact', { kind: 'user' })
  assert.equal((s as any).projector.expectedInput, undefined)

  // 3. Attachment-only prompt forwards IPC attachment and strips localPath/base64Image from emitted user_message
  await s.prompt('in-img', '', { kind: 'user' }, [localAtt])
  const sendCall = calls.filter((c) => c.method === 'send').at(-1)!
  assert.equal(sendCall.params.attachments[0].localPath, '/tmp/local/diagram.png')
  assert.equal(sendCall.params.attachments[0].base64Image, 'iVBORw0KGgo=')

  observer({
    type: 'session-event',
    id: 'native:s-att',
    event: {
      type: 'user/message',
      seq: 11,
      data: { id: 'm11', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'native-img', mediaType: 'image/png', bytes: 2048 } }] },
    },
  })

  const echoed = drafts.filter((d) => d.kind === 'user_message').at(-1) as any
  assert.equal(echoed.input, '')
  assert.equal(echoed.inputId, 'in-img')
  assert.equal(echoed.evidence, 'acknowledged')
  assert.deepEqual(echoed.attachments, [{
    id: 'att-1',
    name: 'diagram.png',
    kind: 'image',
    mediaType: 'image/png',
    size: 2048,
    ref: '/api/v1/attachments/att-1',
  }])
  assert.equal('localPath' in echoed.attachments[0], false)
  assert.equal('base64Image' in echoed.attachments[0], false)

  for (const e of drafts) {
    assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
  }
  await a.dispose()
})

test('DshSession.prompt("/compact") handledAsCommand emits 1 command_result while late command/done after executeCommand stays suppressed', async () => {
  let observer: (m: any) => void = () => {}
  const channel = {
    ready: Promise.resolve({}),
    onMessage(cb: (m: any) => void) { observer = cb; return () => {} },
    async request(method: string, params: any) {
      if (method === 'open') return { engineRef: 'native:' + params.platformSessionId }
      if (method === 'commands.execute') {
        // Resolve BEFORE command/done arrives (late arrival test)
        return { ok: true, handled: true, command: 'compact', commandId: 'cmd-late', output: 'Compacted.' }
      }
      if (method === 'send' && params.text === '/compact') {
        observer({ type: 'session-event', id: 'native:s-late', event: { type: 'command/run', seq: 1, data: { commandId: 'c-prompt', name: 'compact', source: { kind: 'user' } } } })
        observer({ type: 'session-event', id: 'native:s-late', event: { type: 'command/done', seq: 2, data: { commandId: 'c-prompt', kind: 'success', text: 'Done via prompt' } } })
        return { handledAsCommand: true, ok: true, handled: true, command: 'compact', commandId: 'c-prompt', output: 'Done via prompt' }
      }
      return { questions: {}, work: { approvals: [] } }
    },
    async dispose() {},
  }
  const a = createDshAdapter({ channel, DraftEmitter, role: 'agent' })
  const s = await a.open({ sessionId: 's-late', cwd: '/tmp/p' })
  const drafts: SessionEventDraft[] = []
  s.onEvent((e: SessionEventDraft) => drafts.push(e))

  const execRes = await s.executeCommand!({ command: 'compact' })
  assert.equal(execRes.ok, true)
  observer({ type: 'session-event', id: 'native:s-late', event: { type: 'command/run', seq: 3, data: { commandId: 'cmd-late', name: 'compact', source: { kind: 'user' } } } })
  observer({ type: 'session-event', id: 'native:s-late', event: { type: 'command/done', seq: 4, data: { commandId: 'cmd-late', kind: 'success', text: 'Compacted.' } } })
  assert.equal(drafts.filter((d) => d.kind === 'command_result').length, 0, 'late command/done for executeCommand must be suppressed')

  await s.prompt('in-prompt-cmd', '/compact', { kind: 'user' })
  assert.equal(drafts.filter((d) => d.kind === 'command_result').length, 1, 'prompt(/compact) still emits 1 command_result')
  await a.dispose()
})

test('DshAdapter + DeviceNode node.session.command emits exactly 1 command_result and hot-switches permissionMode', async () => {
  const { mkdtempSync, mkdirSync, realpathSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { DeviceNode } = await import('../../node/src/node.ts')
  const { resolveLocations } = await import('../../node/src/locations/resolve.ts')
  const { fileTokenStore } = await import('../../node/src/link/token-store.ts')
  const { FakeHub, waitFor } = await import('../../node/test/helpers/fake-hub.ts')

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-dsh-node-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()
  let observer: (m: any) => void = () => {}
  let openCount = 0

  const channel = {
    ready: Promise.resolve({}),
    onMessage(cb: (m: any) => void) { observer = cb; return () => {} },
    async request(method: string, params: any) {
      if (method === 'open') {
        openCount += 1
        return { engineRef: 'native:' + params.platformSessionId, planMode: false, modeId: 'default' }
      }
      if (method === 'commands.execute') {
        observer({ type: 'session-event', id: 'native:' + params.platformSessionId, event: { type: 'command/run', seq: 1, data: { commandId: 'node-cmd-1', name: params.command, source: { kind: 'user' } } } })
        observer({ type: 'session-event', id: 'native:' + params.platformSessionId, event: { type: 'command/done', seq: 2, data: { commandId: 'node-cmd-1', kind: 'success', text: 'Compacted via node.' } } })
        return { ok: true, handled: true, command: params.command, commandId: 'node-cmd-1', output: 'Compacted via node.' }
      }
      if (method === 'configure') {
        return {
          ...(params.permissionMode !== undefined ? { permissionMode: params.permissionMode, hotSwitched: true } : {}),
          ...(params.planMode !== undefined ? { planMode: params.planMode, modeId: params.planMode ? 'plan' : 'default' } : {}),
        }
      }
      if (method === 'state') return { nativeRequests: [] }
      return {}
    },
    async dispose() {},
  }

  const adapter = createDshAdapter({ channel, DraftEmitter, role: 'agent' })
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [{ id: 'dsh-ord', name: 'DSH', adapter: adapter as any }],
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('dsh-node-pair')
    await node.link.pair('dsh-node-pair')
    await node.start()
    await waitFor(() => !!hub.conn, 4000, 'node connected')

    await hub.call('node.session.open', { sessionId: 'S-DSH-1', agentId: 'dsh-ord', mode: 'new', cwd: workspace, writes: true })
    assert.equal(openCount, 1)

    const cmdRes = await hub.call('node.session.command', { sessionId: 'S-DSH-1', command: 'compact' })
    assert.equal(cmdRes.ok, true)
    assert.equal(cmdRes.output, 'Compacted via node.')

    await new Promise((r) => setTimeout(r, 30))
    const sessionDrafts = (hub.events.get('S-DSH-1') ?? []).map((ev) => ev.draft)
    const cmdEvents = sessionDrafts.filter((e) => e.kind === 'command_result')
    assert.equal(cmdEvents.length, 1, 'DeviceNode + DshAdapter must emit exactly 1 command_result event')
    assert.equal((cmdEvents[0] as any).output, 'Compacted via node.')

    const cfgRes = await hub.call('node.session.configure', { sessionId: 'S-DSH-1', permissionMode: 'read' })
    assert.equal(cfgRes.session.permissionMode, 'read')
    assert.equal(openCount, 1, 'hotSwitched: true prevents tearing down and reopening the session')
  } finally {
    await node.stop()
    await hub.close()
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('DshAdapter and DshSession enforce @anywhereai/protocol bounds on oversized command lists, modes, results, and handledAsCommand', async () => {
  const { AgentCommandsResultSchema, SessionCommandsResultSchema, SessionCommandResultSchema, EVENT_BODY_SCHEMAS } = await import('@anywhereai/protocol')
  const oversizedCommands = Array.from({ length: 520 }, (_, i) => ({
    name: i === 0 ? 'c'.repeat(180) : `cmd-${i}`,
    description: 'd'.repeat(2_500),
    argumentHint: 'h'.repeat(700),
    source: 'native',
    aliases: Array.from({ length: 25 }, (__, j) => `alias-${j}-` + 'a'.repeat(130)),
    modeAction: 'm'.repeat(100),
  }))
  const oversizedModes = Array.from({ length: 65 }, (_, i) => ({
    id: i === 0 ? 'mode-'.padEnd(160, 'x') : `mode-${i}`,
    label: 'L'.repeat(260),
    description: 'D'.repeat(2_500),
  }))
  const channel = {
    ready: Promise.resolve({}),
    onMessage() { return () => {} },
    async request(method: string, params: any) {
      if (method === 'open') return { engineRef: 'native:' + params.platformSessionId }
      if (method === 'commands.list') {
        return {
          commands: oversizedCommands,
          modes: oversizedModes,
          planMode: true,
          modeId: 'p'.repeat(180),
        }
      }
      if (method === 'commands.execute') {
        return {
          ok: false,
          handled: true,
          command: 'x'.repeat(250),
          output: 'O'.repeat(1_050_000),
          error: 'E'.repeat(2_500),
          planMode: true,
          modeId: 'p'.repeat(180),
          reason: 'R'.repeat(2_500),
        }
      }
      if (method === 'send') {
        return {
          handledAsCommand: true,
          ok: false,
          handled: true,
          command: 'y'.repeat(250),
          args: 'A'.repeat(105_000),
          error: 'E'.repeat(2_500),
          planMode: false,
          modeId: 'd'.repeat(180),
          reason: 'R'.repeat(2_500),
        }
      }
      return { questions: {}, work: { approvals: [] } }
    },
    async dispose() {},
  }

  const a = createDshAdapter({ channel, DraftEmitter, role: 'agent' })
  const agentList = await a.listCommands!()
  assert.equal(AgentCommandsResultSchema.safeParse(agentList).success, true)
  assert.equal(agentList.commands.length, 500)
  assert.equal(agentList.modes!.length, 50)
  assert.equal(agentList.modeId!.length, 120)

  const s = await a.open({ sessionId: 's-bounds', cwd: '/tmp/b' })
  const drafts: SessionEventDraft[] = []
  s.onEvent((e: SessionEventDraft) => drafts.push(e))

  const sessionList = await s.listCommands!()
  assert.equal(SessionCommandsResultSchema.safeParse(sessionList).success, true)
  assert.equal(sessionList.commands.length, 500)
  assert.equal(sessionList.modes!.length, 50)

  const execRes = await s.executeCommand!({ command: 'test' })
  assert.equal(SessionCommandResultSchema.safeParse(execRes).success, true)
  assert.equal(execRes.error!.length, 2_000)
  assert.equal(execRes.modeId!.length, 120)
  assert.ok(execRes.output!.length <= 1_000_000)

  await s.prompt('in-bounds', '/huge', { kind: 'user' })
  for (const e of drafts) {
    assert.ok(EVENT_BODY_SCHEMAS.some((schema) => schema.safeParse(e).success), JSON.stringify(e))
  }
  await a.dispose()
})

test('binding part rotation drains buffered unrouted frames without truncating turn head; same-ref binding preserves projector', async () => {
  let observer: (m: any) => void = () => {}
  const channel = {
    ready: Promise.resolve({}),
    onMessage(cb: (m: any) => void) { observer = cb; return () => {} },
    async request(method: string) {
      if (method === 'open') return { engineRef: 'part-1' }
      return { questions: {}, work: { approvals: [] } }
    },
    async dispose() {},
  }
  const a = createDshAdapter({ channel, DraftEmitter, role: 'chief' })
  const s = await a.open({ sessionId: 'bot-ses', cwd: '/tmp/p' })
  const drafts: SessionEventDraft[] = []
  s.onEvent((e: SessionEventDraft) => drafts.push(e))

  // Turn 1 on part-1
  observer({ type: 'session-event', id: 'part-1', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } })
  observer({ type: 'assistant-stream', id: 'part-1', frame: { type: 'start', attemptId: 'att-1' } })
  observer({ type: 'assistant-stream', id: 'part-1', frame: { type: 'chunk', attemptId: 'att-1', index: 0, chunk: { type: 'text-delta', text: 'First half ' } } })

  // Same-ref binding (e.g. model configure) must NOT wipe projector mid-turn!
  observer({ type: 'binding', platformSessionId: 'bot-ses', engineRef: 'part-1', botId: 'bot-1' })
  observer({ type: 'assistant-stream', id: 'part-1', frame: { type: 'chunk', attemptId: 'att-1', index: 1, chunk: { type: 'text-delta', text: 'second half' } } })
  observer({ type: 'session-event', id: 'part-1', event: { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } } })

  const part1Text = drafts.filter((d) => d.kind === 'text_delta').map((d) => (d as { text: string }).text).join('')
  assert.equal(part1Text, 'First half second half', 'same-ref binding must preserve active stream state')

  // Part rotation to part-2: early turn/start + user/message + opening text_delta arrive BEFORE binding!
  const beforeCount = drafts.length
  observer({ type: 'session-event', id: 'part-2', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } })
  observer({ type: 'session-event', id: 'part-2', event: { type: 'user/message', seq: 2, data: { id: 'u2', content: [{ type: 'text', text: '[turn_done] child done' }], source: { kind: 'bot', role: 'anywhere-wake', anywhereKind: 'anywhere-event' } } } })
  observer({ type: 'assistant-stream', id: 'part-2', frame: { type: 'start', attemptId: 'att-2' } })
  observer({ type: 'assistant-stream', id: 'part-2', frame: { type: 'chunk', attemptId: 'att-2', index: 0, chunk: { type: 'text-delta', text: 'Opening sentence of part 2. ' } } })

  // Now binding arrives for part-2, followed by the rest of the reply
  observer({ type: 'binding', platformSessionId: 'bot-ses', engineRef: 'part-2', botId: 'bot-1' })
  observer({ type: 'assistant-stream', id: 'part-2', frame: { type: 'chunk', attemptId: 'att-2', index: 1, chunk: { type: 'text-delta', text: 'Closing sentence.' } } })
  observer({ type: 'session-event', id: 'part-2', event: { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } } })

  const part2Drafts = drafts.slice(beforeCount)
  assert.equal(part2Drafts.filter((d) => d.kind === 'turn_started').length, 1, 'part-2 turn_started must be replayed from unrouted')
  const part2User = part2Drafts.find((d) => d.kind === 'user_message') as any
  assert.ok(part2User, 'anywhere-wake user_message must be projected cleanly')
  assert.deepEqual(part2User.origin, { kind: 'automation', source: 'chief-events' })
  const part2Text = part2Drafts.filter((d) => d.kind === 'text_delta').map((d) => (d as { text: string }).text).join('')
  assert.equal(part2Text, 'Opening sentence of part 2. Closing sentence.', 'opening text deltas must not be truncated on part rotation')

  // Hidden daily-digest wake wrapped as `kind: 'bot', anywhereKind: 'anywhere-daily-digest'` stays hidden
  const beforeHidden = drafts.length
  observer({ type: 'session-event', id: 'part-2', event: { type: 'user/message', seq: 4, data: { id: 'u3', content: [{ type: 'text', text: '[Anywhere daily digest]' }], source: { kind: 'bot', role: 'anywhere-wake', anywhereKind: 'anywhere-daily-digest' } } } })
  assert.equal(drafts.slice(beforeHidden).filter((d) => d.kind === 'user_message').length, 0)

  await a.dispose()
})

test('createDshHost wraps wakes with ds-bot part-switch-safe source.kind=bot + anywhereKind and flushes before ack', async () => {
  const { createDshHost } = await import('../src/dsh-adapter.ts')
  let flushed: unknown[] = []
  const fakeSession = { id: 'chief-part-1' }
  const host = createDshHost(
    {
      get(name: string) {
        if (name === 'sessions') return { async flush(s: unknown) { flushed.push(s) } }
        return undefined
      },
      on() { return () => {} },
      effect() {},
    },
    { createUserMessage: (input) => input },
  )
  const wakeMsg = host.makeMessage('[project_escalation] hello', 'anywhere-event') as any
  assert.equal(wakeMsg.source.kind, 'bot')
  assert.equal(wakeMsg.source.role, 'anywhere-wake')
  assert.equal(wakeMsg.source.anywhereKind, 'anywhere-event')
  assert.equal(wakeMsg.source.handoff, undefined)

  const digestMsg = host.makeMessage('[Anywhere daily digest]', 'anywhere-daily-digest') as any
  assert.equal(digestMsg.source.kind, 'bot')
  assert.equal(digestMsg.source.anywhereKind, 'anywhere-daily-digest')

  await host.flushSession?.({ id: 'chief-part-1', followup() {}, session: fakeSession } as any)
  assert.deepEqual(flushed, [fakeSession])
})

test('multi-adapter HostChannel does not let Chief hijack Project Bot vault-observation requestId', async () => {
  const { EventEmitter } = await import('node:events')
  const { HostChannel } = await import('../runtime/channel.mjs' as string)
  const sentToHost: any[] = []
  const fakeChild = Object.assign(new EventEmitter(), {
    connected: true,
    exitCode: null,
    send(msg: any, cb?: (err?: Error | null) => void) {
      if (msg?.type === 'request') {
        const engineRef = msg.params?.botId === 'bot_proj' ? 'native:project-bot' : 'native:chief'
        queueMicrotask(() => fakeChild.emit('message', { type: 'response', id: msg.id, value: { engineRef } }))
      } else {
        sentToHost.push(msg)
      }
      cb?.(null)
      return true
    },
    kill() {},
  })
  const channel = new HostChannel(fakeChild)
  fakeChild.emit('message', { type: 'ready' })

  const observedCalls: any[] = []
  const chiefAdapter = createDshAdapter({
    channel,
    DraftEmitter,
    role: 'chief',
    observeVault: async (p: any) => { observedCalls.push({ by: 'chief', p }); return { accepted: 1, results: [{ ok: true }] } },
  })
  const projectBotAdapter = createDshAdapter({
    channel,
    DraftEmitter,
    role: 'chief',
    fixedBotId: 'bot_proj',
    observeVault: async (p: any) => {
      observedCalls.push({ by: 'project-bot', p })
      await new Promise((r) => setTimeout(r, 20))
      return {
        accepted: 0,
        results: [{
          ok: false,
          code: 'E_CONFLICT',
          issues: [{ path: 'projects/anywhereai', issues: [{ code: 'E_STALE_BASE', line: 1, expected: 'rev 76', fix: 're-read' }] }],
        }],
      }
    },
  })

  await chiefAdapter.open({ sessionId: 'ses_chief', cwd: '/tmp/v' })
  await projectBotAdapter.open({ sessionId: 'ses_pbot', cwd: '/tmp/v' })

  // Host emits vault-observation for the Project Bot's native session
  fakeChild.emit('message', {
    type: 'vault-observation',
    requestId: 'req-pbot-1',
    id: 'native:project-bot',
    reads: [],
    writes: [{ path: 'projects/anywhereai', body: '# stale' }],
  })

  // Immediately after synchronous dispatch, Chief MUST NOT have replied fake { ok: true }
  assert.equal(sentToHost.length, 0, 'non-owning Chief adapter must not hijack requestId with premature ok:true')

  // Wait for Project Bot adapter's async observeVault to finish
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(observedCalls.length, 1)
  assert.equal(observedCalls[0].by, 'project-bot')
  assert.equal(sentToHost.length, 1)
  assert.equal(sentToHost[0].type, 'vault-observation-result')
  assert.equal(sentToHost[0].requestId, 'req-pbot-1')
  assert.equal(sentToHost[0].ok, false, 'real Core conflict error must reach host instead of being swallowed')
  assert.equal(sentToHost[0].code, 'E_CONFLICT')

  // Unclaimed observation (unknown native id) still receives a single fallback ack from HostChannel
  fakeChild.emit('message', {
    type: 'vault-observation',
    requestId: 'req-unknown',
    id: 'native:orphan',
    reads: [],
    writes: [],
  })
  assert.equal(sentToHost.length, 2)
  assert.equal(sentToHost[1].requestId, 'req-unknown')
  assert.equal(sentToHost[1].ok, true)
  assert.equal(sentToHost[1].unclaimed, true)

  await chiefAdapter.dispose()
  await projectBotAdapter.dispose()
})

test('snapshot coalesces concurrent state requests across adapters, retries once on transient failure, and suppresses E_DSH_PENDING_SYNC during shutdown', async () => {
  // 1) Coalescing across multiple adapters sharing one channel + transient retry recovery
  let stateCalls = 0
  let resolveFirstState: (() => void) | undefined
  const sharedChannel = {
    ready: Promise.resolve({}),
    dead: false,
    onMessage() { return () => {} },
    async request(method: string, params: any) {
      if (method === 'open') return { engineRef: 'native:' + (params.botId ?? 'chief') }
      if (method === 'state') {
        stateCalls++
        if (stateCalls === 1) {
          await new Promise<void>((r) => { resolveFirstState = r })
          throw Object.assign(new Error('transient hiccup'), { code: 'E_CHIEF_TIMEOUT' })
        }
        await new Promise((r) => setTimeout(r, 15))
        return {
          questions: {
            'native:chief': { id: 'q-recovered', question: 'Proceed?', options: [{ label: 'Yes' }] },
          },
          work: { approvals: [] },
        }
      }
      return true
    },
    async dispose() {},
  }
  const chief = createDshAdapter({ channel: sharedChannel, DraftEmitter, role: 'chief' })
  const bot = createDshAdapter({ channel: sharedChannel, DraftEmitter, role: 'chief', fixedBotId: 'bot-1' })
  const sChief = await chief.open({ sessionId: 'ses-chief', cwd: '/tmp/v' })
  const sBot = await bot.open({ sessionId: 'ses-bot', cwd: '/tmp/v' })
  const chiefEvents: SessionEventDraft[] = []
  const botEvents: SessionEventDraft[] = []
  sChief.onEvent((e: SessionEventDraft) => chiefEvents.push(e))
  sBot.onEvent((e: SessionEventDraft) => botEvents.push(e))

  await new Promise((r) => setTimeout(r, 20))
  assert.equal(stateCalls, 1, 'concurrent snapshots across Chief and server-bot adapters must coalesce into 1 state IPC')
  resolveFirstState!()
  await new Promise((r) => setTimeout(r, 300))

  assert.equal(stateCalls, 2, 'coalesced retry fires once after transient failure')
  assert.equal(chiefEvents.some((e) => e.kind === 'notice' && (e as any).code === 'E_DSH_PENDING_SYNC'), false)
  assert.equal(botEvents.some((e) => e.kind === 'notice' && (e as any).code === 'E_DSH_PENDING_SYNC'), false)
  assert.equal(chiefEvents.some((e) => e.kind === 'app_request' && (e as any).requestId === 'q-recovered'), true)
  await chief.dispose()
  await bot.dispose()

  // 2) Shutdown / E_CHIEF_HOST_EXIT must NOT emit E_DSH_PENDING_SYNC
  const exitChannel = {
    ready: Promise.resolve({}),
    dead: false,
    onMessage() { return () => {} },
    async request(method: string) {
      if (method === 'open') return { engineRef: 'native:exit' }
      if (method === 'state') {
        exitChannel.dead = true
        throw Object.assign(new Error('E_CHIEF_HOST_EXIT'), { code: 'E_CHIEF_HOST_EXIT' })
      }
      return true
    },
    async dispose() {},
  }
  const exitAdapter = createDshAdapter({ channel: exitChannel, DraftEmitter, role: 'chief' })
  const sExit = await exitAdapter.open({ sessionId: 'ses-exit', cwd: '/tmp/v' })
  const exitEvents: SessionEventDraft[] = []
  sExit.onEvent((e: SessionEventDraft) => exitEvents.push(e))
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(exitEvents.some((e) => e.kind === 'notice' && (e as any).code === 'E_DSH_PENDING_SYNC'), false)
  await exitAdapter.dispose()

  // 3) Genuine persistent failure on an open live channel emits E_DSH_PENDING_SYNC after retry
  let persistentCalls = 0
  const brokenChannel = {
    ready: Promise.resolve({}),
    dead: false,
    onMessage() { return () => {} },
    async request(method: string) {
      if (method === 'open') return { engineRef: 'native:broken' }
      if (method === 'state') {
        persistentCalls++
        throw Object.assign(new Error('DS-Bot state unreachable'), { code: 'E_CHIEF_COMMAND_FAILED' })
      }
      return true
    },
    async dispose() {},
  }
  const brokenAdapter = createDshAdapter({ channel: brokenChannel, DraftEmitter, role: 'chief' })
  const sBroken = await brokenAdapter.open({ sessionId: 'ses-broken', cwd: '/tmp/v' })
  const brokenEvents: SessionEventDraft[] = []
  sBroken.onEvent((e: SessionEventDraft) => brokenEvents.push(e))
  await new Promise((r) => setTimeout(r, 320))
  assert.equal(persistentCalls, 2)
  assert.equal(brokenEvents.filter((e) => e.kind === 'notice' && (e as any).code === 'E_DSH_PENDING_SYNC').length, 1)
  await brokenAdapter.dispose()
})

test('vault-observation retries transient Core disconnects and avoids spamming E_DSH_VAULT_SYNC in chat (Issue #19)', async () => {
  const mkHarness = (observeVault: (p: any) => Promise<any>) => {
    let observer: (m: unknown) => void = () => {}
    const sent: any[] = []
    const channel = {
      ready: Promise.resolve({}),
      onMessage(cb: (m: unknown) => void) { observer = cb; return () => {} },
      send(msg: any) { sent.push(msg); return true },
      async request(method: string) {
        if (method === 'open') return { engineRef: 'native:chief' }
        if (method === 'state') return { questions: {}, work: { approvals: [] } }
        return true
      },
      async dispose() {},
    }
    const a = createDshAdapter({ channel, DraftEmitter, role: 'chief', observeVault, vaultObserveRetryDelaysMs: [5, 10] })
    return { a, sent, fire: (msg: any) => observer(msg) }
  }

  // 1) Transient disconnect (E_OUTCOME_UNKNOWN -> E_DEVICE_OFFLINE -> ok) succeeds transparently with zero chat notices
  let attempts1 = 0
  const h1 = mkHarness(async () => {
    attempts1++
    if (attempts1 === 1) throw Object.assign(new Error('connection lost'), { code: 'E_OUTCOME_UNKNOWN' })
    if (attempts1 === 2) throw Object.assign(new Error('not connected'), { code: 'E_DEVICE_OFFLINE' })
    return { accepted: 1, results: [{ ok: true, revisions: [{ path: 'inbox/tasks', revision: 3 }] }] }
  })
  const s1 = await h1.a.open({ sessionId: 'chief-retry-ok', cwd: '/tmp/v' })
  const drafts1: SessionEventDraft[] = []
  s1.onEvent((e: SessionEventDraft) => drafts1.push(e))
  h1.fire({ type: 'vault-observation', requestId: 'req-ok', id: 'native:chief', reads: [], writes: [{ path: 'inbox/tasks', body: '# ok' }] })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(attempts1, 3)
  assert.equal(h1.sent.length, 1)
  assert.equal(h1.sent[0].ok, true)
  assert.equal(h1.sent[0].requestId, 'req-ok')
  assert.equal(drafts1.some((d) => d.kind === 'notice' && (d as any).code === 'E_DSH_VAULT_SYNC'), false)
  await h1.a.dispose()

  // 2) Exhausted retries on synchronous requestId write report back to tool call without emitting chat notice
  let attempts2 = 0
  const h2 = mkHarness(async () => {
    attempts2++
    throw Object.assign(new Error('not connected'), { code: 'E_DEVICE_OFFLINE' })
  })
  const s2 = await h2.a.open({ sessionId: 'chief-retry-fail', cwd: '/tmp/v' })
  const drafts2: SessionEventDraft[] = []
  s2.onEvent((e: SessionEventDraft) => drafts2.push(e))
  h2.fire({ type: 'vault-observation', requestId: 'req-fail', id: 'native:chief', reads: [], writes: [{ path: 'inbox/tasks', body: '# x' }] })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(attempts2, 3, 'initial attempt + 2 configured retries')
  assert.equal(h2.sent.length, 1)
  assert.equal(h2.sent[0].ok, false)
  assert.equal(h2.sent[0].code, 'E_DEVICE_OFFLINE')
  assert.match(h2.sent[0].feedback, /本地磁盘文件已写入/)
  assert.equal(drafts2.some((d) => d.kind === 'notice' && (d as any).code === 'E_DSH_VAULT_SYNC'), false, 'synchronous tool call must not spam red vault sync banner in chat')
  await h2.a.dispose()

  // 3) Read-only observation failure never emits E_DSH_VAULT_SYNC in chat
  const h3 = mkHarness(async () => {
    throw Object.assign(new Error('not connected'), { code: 'E_DEVICE_OFFLINE' })
  })
  const s3 = await h3.a.open({ sessionId: 'chief-read-fail', cwd: '/tmp/v' })
  const drafts3: SessionEventDraft[] = []
  s3.onEvent((e: SessionEventDraft) => drafts3.push(e))
  h3.fire({ type: 'vault-observation', requestId: 'req-read', id: 'native:chief', reads: [{ path: 'AGENTS.md', body: '# rules' }], writes: [] })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(h3.sent.length, 1)
  assert.equal(h3.sent[0].ok, true)
  assert.equal(h3.sent[0].syncError, 'E_DEVICE_OFFLINE')
  assert.equal(drafts3.some((d) => d.kind === 'notice' && (d as any).code === 'E_DSH_VAULT_SYNC'), false)
  await h3.a.dispose()

  // 4) Non-transient error (E_FORBIDDEN) fails immediately without retrying
  let attempts4 = 0
  const h4 = mkHarness(async () => {
    attempts4++
    throw Object.assign(new Error('forbidden'), { code: 'E_FORBIDDEN' })
  })
  const s4 = await h4.a.open({ sessionId: 'chief-forbid', cwd: '/tmp/v' })
  h4.fire({ type: 'vault-observation', requestId: 'req-forbid', id: 'native:chief', reads: [], writes: [{ path: 'inbox/tasks', body: '# x' }] })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(attempts4, 1, 'non-transient errors must not be retried')
  assert.equal(h4.sent[0].ok, false)
  assert.equal(h4.sent[0].code, 'E_FORBIDDEN')
  await h4.a.dispose()

  // 5) Asynchronous fallback write (no requestId) retries and only emits E_DSH_VAULT_SYNC once retries are exhausted
  let attempts5 = 0
  const h5 = mkHarness(async () => {
    attempts5++
    throw Object.assign(new Error('connection lost'), { code: 'E_OUTCOME_UNKNOWN' })
  })
  const s5 = await h5.a.open({ sessionId: 'chief-async-fail', cwd: '/tmp/v' })
  const drafts5: SessionEventDraft[] = []
  s5.onEvent((e: SessionEventDraft) => drafts5.push(e))
  h5.fire({ type: 'vault-observation', id: 'native:chief', reads: [], writes: [{ path: 'inbox/tasks', body: '# x' }] })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(attempts5, 3)
  assert.equal(drafts5.filter((d) => d.kind === 'notice' && (d as any).code === 'E_DSH_VAULT_SYNC').length, 1)
  await h5.a.dispose()
})

test('DshAdapter preserves durable turn/start across >512 unrouted stream chunks and seeds running state from open()', async () => {
  // 1) Over 512 streaming chunks arrive BEFORE node.session.open binds the Bot: ephemeral assistant-stream chunks
  //    evict first so durable turn/start, assistant/message, and turn/end survive intact.
  const listeners = new Set<(m: any) => void>()
  const channel = {
    ready: Promise.resolve({}),
    onMessage(cb: (m: any) => void) { listeners.add(cb); return () => listeners.delete(cb) },
    async request(method: string) {
      if (method === 'open') return { engineRef: 'bot-opsd-shift', running: true }
      if (method === 'state') return { questions: {}, work: { approvals: [] } }
      return true
    },
    async dispose() {},
  }
  const emit = (msg: any) => { for (const fn of listeners) fn(msg) }

  // Also test the pre-adapter early buffer helper (used in device.mjs during bot.create)
  const preAdapterBuf = new Map<string, any[]>()
  bufferUnroutedMessage(preAdapterBuf, 'bot-opsd-shift', { type: 'session-event', id: 'bot-opsd-shift', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } })
  bufferUnroutedMessage(preAdapterBuf, 'bot-opsd-shift', { type: 'assistant-stream', id: 'bot-opsd-shift', frame: { type: 'start', attemptId: 'att-1', revision: 1 } })
  for (let i = 0; i < 600; i++) {
    bufferUnroutedMessage(preAdapterBuf, 'bot-opsd-shift', {
      type: 'assistant-stream',
      id: 'bot-opsd-shift',
      frame: { type: 'chunk', attemptId: 'att-1', revision: i + 2, index: i, chunk: { type: 'text-delta', index: 0, text: '字' } },
    })
  }
  assert.equal(preAdapterBuf.get('bot-opsd-shift')?.length, 512, 'buffer stays bounded at 512 frames')
  assert.equal(
    preAdapterBuf.get('bot-opsd-shift')?.[0]?.type,
    'session-event',
    'durable turn/start must not be evicted by ephemeral assistant-stream chunks',
  )

  const a = createDshAdapter({ channel, DraftEmitter, role: 'chief', fixedBotId: 'bot-opsd-shift' })
  for (const msg of preAdapterBuf.get('bot-opsd-shift') ?? []) a.routeMessage(msg)

  const s = await a.open({ sessionId: 'ses_opsd_shift_1', cwd: '/tmp/v' })
  assert.equal(s.state(), 'running', 'open() returning running=true must mark session running before observer replays')

  const drafts: SessionEventDraft[] = []
  s.onEvent((d: SessionEventDraft) => drafts.push(d))
  assert.equal(drafts[0]?.kind, 'turn_started', 'buffered turn/start must survive >512 stream chunks')
  assert.equal(s.state(), 'running', 'session stays running mid-kickoff until turn/end arrives')

  emit({
    type: 'session-event',
    id: 'bot-opsd-shift',
    event: {
      type: 'assistant/message',
      seq: 2,
      data: {
        message: {
          id: 'kickoff-msg-1',
          content: [
            { type: 'reasoning', text: '整理 opsd-shift 项目配置。' },
            { type: 'text', text: '当前一切就绪，等你直接交代任务。' },
          ],
        },
      },
    },
  })
  assert.equal(s.state(), 'running', 'session stays running between assistant/message and turn/end')

  emit({
    type: 'session-event',
    id: 'bot-opsd-shift',
    event: { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  })
  assert.equal(s.state(), 'idle', 'session transitions to idle once turn/end arrives')
  assert.equal(drafts.filter((d) => d.kind === 'turn_ended').length, 1)
  assert.deepEqual((drafts.find((d) => d.kind === 'turn_ended') as any)?.outcome, { kind: 'completed' })
  assert.equal(drafts.filter((d) => d.kind === 'notice').length, 0, 'no stream gap/mismatch notices after stream eviction')
  await a.dispose()

  // 2) Even if NO turn/start was buffered at all, open({ running: true }) keeps s.state() === 'running' until turn/end
  const a2 = createDshAdapter({ channel, DraftEmitter, role: 'chief', fixedBotId: 'bot-opsd-shift' })
  const s2 = await a2.open({ sessionId: 'ses_opsd_shift_2', cwd: '/tmp/v' })
  const drafts2: SessionEventDraft[] = []
  s2.onEvent((d: SessionEventDraft) => drafts2.push(d))
  assert.equal(s2.state(), 'running')
  emit({
    type: 'session-event',
    id: 'bot-opsd-shift',
    event: { type: 'turn/end', seq: 10, data: { turn: 1, reason: { kind: 'completed' } } },
  })
  assert.equal(s2.state(), 'idle')
  await a2.dispose()
})

test('DshAdapter recovers idle state after post-turn compaction, part rotation, subagent-end, and cancel() stop-reconcile', async () => {
  const listeners: Array<(m: any) => void> = []
  const emit = (m: any) => { for (const fn of [...listeners]) fn(m) }
  let stopRunningReply = false
  const channel = {
    ready: Promise.resolve(),
    onMessage(fn: (m: any) => void) {
      listeners.push(fn)
      return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) }
    },
    async request(method: string) {
      if (method === 'open') return { engineRef: 'part-1', running: false }
      if (method === 'state') return { nativeRequests: [] }
      if (method === 'stop') return { stopped: true, running: stopRunningReply }
      return {}
    },
    async dispose() {},
  }

  const a = createDshAdapter({ channel, DraftEmitter, role: 'chief', fixedBotId: 'bot-project' })
  const s = await a.open({ sessionId: 'ses_post_compact', cwd: '/tmp/v' })
  const drafts: SessionEventDraft[] = []
  s.onEvent((d: SessionEventDraft) => drafts.push(d))

  // 1) Turn finishes -> post-turn compaction starts and ends -> state MUST return to idle
  emit({ type: 'session-event', id: 'part-1', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } })
  assert.equal(s.state(), 'running')
  emit({ type: 'session-event', id: 'part-1', event: { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } } })
  assert.equal(s.state(), 'idle')
  emit({ type: 'session-event', id: 'part-1', event: { type: 'compaction/start', seq: 3, data: {} } })
  assert.equal(s.state(), 'running')
  emit({ type: 'session-event', id: 'part-1', event: { type: 'compaction/end', seq: 4, data: {} } })
  assert.equal(s.state(), 'idle', 'post-turn compaction_ended must return adapter state to idle')

  // 2) Part rotation clears stale running state on superseded part-1
  emit({ type: 'session-event', id: 'part-1', event: { type: 'compaction/start', seq: 5, data: {} } })
  assert.equal(s.state(), 'running')
  emit({ type: 'binding', platformSessionId: 'ses_post_compact', engineRef: 'part-2', botId: 'bot-project' })
  assert.equal(s.state(), 'idle', 'binding to rotated part-2 must clear superseded part-1 running flag')

  // 3) Abnormal subagent-end clears child projector running flag even without child turn/end
  emit({ type: 'subagent-start', id: 'part-2', childId: 'child-9', runId: 'run-9', info: { label: 'worker' } })
  emit({ type: 'session-event', id: 'child-9', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } })
  assert.equal(s.state(), 'running')
  emit({ type: 'subagent-end', id: 'part-2', childId: 'child-9', runId: 'run-9', info: { stopReason: 'error' } })
  assert.equal(s.state(), 'idle', 'subagent-end must clear child projector running state')

  // 4) Manual cancel() reconciles drifted running=true when host stop reports running=false
  emit({ type: 'session-event', id: 'part-2', event: { type: 'turn/start', seq: 10, data: { turn: 2 } } })
  assert.equal(s.state(), 'running')
  stopRunningReply = false
  await s.cancel!()
  assert.equal(s.state(), 'idle', 'cancel() receiving running=false from host must reconcile stuck running projectors')

  await a.dispose()
})

test('DshAdapter forwards sessionAttachmentDir on open and preserves normalizedLocalPath & imageError across IPC send', async () => {
  const calls: Array<{ method: string; params: any }> = []
  const channel = {
    ready: Promise.resolve({}),
    onMessage() { return () => {} },
    async request(method: string, params: any) {
      calls.push({ method, params })
      if (method === 'open') return { engineRef: 'native:' + params.platformSessionId }
      return { accepted: true }
    },
    async dispose() {},
  }
  const a = createDshAdapter({ channel, DraftEmitter, role: 'chief' })
  const s = await a.open({
    sessionId: 'ses_att_ipc',
    cwd: '/tmp/ws',
    sessionAttachmentDir: '/Users/alice/.anywhereai/attachments/ses_att_ipc',
  })
  const openCall = calls.find((c) => c.method === 'open')!
  assert.equal(openCall.params.sessionAttachmentDir, '/Users/alice/.anywhereai/attachments/ses_att_ipc')

  await s.prompt('in-1', 'check image', { kind: 'user' }, [
    {
      id: 'att_ipc_1',
      name: 'shot.webp',
      kind: 'image',
      mediaType: 'image/png',
      localPath: '/Users/alice/.anywhereai/attachments/ses_att_ipc/att_ipc_1_shot.webp',
      normalizedLocalPath: '/Users/alice/.anywhereai/attachments/ses_att_ipc/att_ipc_1_shot.webp.norm.png',
      base64Image: 'iVBORw0KGgo=',
    },
    {
      id: 'att_ipc_2',
      name: 'broken.heic',
      kind: 'image',
      mediaType: 'image/heic',
      localPath: '/Users/alice/.anywhereai/attachments/ses_att_ipc/att_ipc_2_broken.heic',
      imageError: {
        code: 'E_UNSUPPORTED_MEDIA',
        reason: 'transcode_unavailable',
        fileName: 'broken.heic',
        declaredMediaType: 'image/heic',
      },
    },
  ])
  const sendCall = calls.find((c) => c.method === 'send')!
  assert.equal(sendCall.params.attachments[0].normalizedLocalPath, '/Users/alice/.anywhereai/attachments/ses_att_ipc/att_ipc_1_shot.webp.norm.png')
  assert.deepEqual(sendCall.params.attachments[1].imageError, {
    code: 'E_UNSUPPORTED_MEDIA',
    reason: 'transcode_unavailable',
    fileName: 'broken.heic',
    declaredMediaType: 'image/heic',
  })
  await a.dispose()
})
