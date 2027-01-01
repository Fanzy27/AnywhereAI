// Native DSH root sessions. Uses pinned upstream sessionController, questions,
// approvals and subagents; DS-Bot is deliberately absent from this profile.
import { fileURLToPath } from 'node:url'
import { basename, dirname, join, resolve } from 'node:path'
import { realpathSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { stringify } from 'yaml'
import { initProfile, loadLayeredEnv, loadProfileDirectory, resolveProfileDir } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import * as bridge from '@anywhereai/agents'
import { NativeRequests } from './native-requests.mjs'
import { buildSubagentPromptRequest, mapSubagentDescendants, subagentHostError } from './subagent-mapping.mjs'
import { resolveDshForkAtSeq } from './fork-boundary.mjs'
import { providerConfig, webSearchPatchEntries } from './provider.mjs'
import { discoverProviderModels } from './models.mjs'
import { installVaultObserver } from './vault-observer.mjs'
import { platformContract, resolveCompiledPlatformPrompt } from './platform-prompt.mjs'
import { resolveSharedSkillsDir, syncSharedSkills } from './builtin-skills.mjs'
import { mapDshCommandErrorCode, sendPromptWithAttachments } from './host-attachments.mjs'
import { askDshSideQuestion } from './host-side-ask.mjs'
import { attachRipgrepSubprocessFallback, ensureRipgrepSupport } from './ripgrep-shim.mjs'
import {
  applyDshMode,
  executeDshCommand,
  hasModeIntent,
  listDshCommands,
  listDshSkills,
  parseSlashInput,
  readDshModeState,
  readPlanState,
  resolveLiveAgent,
  resolvePresetService,
  setPlanState,
  targetPlanFromParams,
} from './host-commands.mjs'

const PROFILE='anywhere-agent',BUNDLES=['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app']
const ANCHOR=process.env.AA_DSH_INSTALL_ANCHOR||fileURLToPath(new URL('../package.json',import.meta.url))
// Real provider catalogue (models.mjs): every advertised model + its reasoning-effort levels.
const discovered=await discoverProviderModels(process.env)
const {provider,model,plugin:providerPlugin}=providerConfig(process.env,discovered.models)
const lookupContextWindow=(modelId)=>{
  const id=typeof modelId==='string'&&modelId!==''?modelId:undefined
  if(!id)return undefined
  const hit=discovered.models.find(m=>String(m.id)===id)
  return Number.isFinite(hit?.contextWindow)&&hit.contextWindow>0?Math.round(hit.contextWindow):undefined
}
const readSessionContextWindow=(agent,fallbackModel)=>{
  try{
    const cw=agent?.session?.requestContext?.()?.contextWindow
    if(Number.isFinite(cw)&&cw>0)return Math.round(cw)
  }catch{}
  return lookupContextWindow(fallbackModel)
}
const canonicalizePath = (rawPath) => {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return rawPath
  const abs = resolve(rawPath)
  const real = realpathSync.native ?? realpathSync
  try {
    return real(abs)
  } catch {
    // Target directory may not exist yet: canonicalize the nearest existing ancestor and re-join tail segments.
    const tail = []
    let cur = abs
    while (true) {
      const parent = dirname(cur)
      if (parent === cur) return abs
      tail.unshift(basename(cur))
      cur = parent
      try {
        return join(real(cur), ...tail)
      } catch { /* keep walking up ancestors */ }
    }
  }
}
const workspaceRoot = canonicalizePath(process.cwd())
const vault = canonicalizePath(process.env.AA_VAULT || join(process.env.AA_HOME || process.env.DSH_HOME || process.cwd(), 'vault'))
const emit=message=>{if(process.connected)process.send(message)}
const bindings=new Map(),owned=new Set(),childParents=new Map(),selections=new Map(),pendingObserve=new Map()
const requestObserve=(payload,timeoutMs=15000)=>{
  if(!process.connected)return Promise.resolve({ok:true,skipped:true})
  const requestId=randomUUID()
  return new Promise(resolve=>{
    const timer=setTimeout(()=>{
      pendingObserve.delete(requestId)
      const hasWrites=Array.isArray(payload?.writes)&&payload.writes.length>0
      resolve(hasWrites
        ? {ok:false,timedOut:true,code:'E_VAULT_SYNC_TIMEOUT',paths:payload.writes.map(w=>w?.path).filter(Boolean),feedback:'[Anywhere 文档同步超时] 本次 Vault 文档写入同步超时，尚未确认生效，请先重新读取文档确认当前内容后再重试。'}
        : {ok:true,timedOut:true})
    },timeoutMs)
    timer.unref?.()
    pendingObserve.set(requestId,{resolve,timer})
    emit({type:'vault-observation',requestId,...payload})
  })
}
let app,stage='profile',stopping=false
try {
  const dir=resolveProfileDir(PROFILE)
  initProfile(dir,BUNDLES)
  const profile=loadProfileDirectory('dsh',dir,ANCHOR)
  if(profile.skippedBundles.some(b=>BUNDLES.includes(b.packageName)))throw new Error('E_DSH_REQUIRED_BUNDLE')
  const patch=join(dirname(profile.dir),'anywhere-agent.patch.yml')
  writeFileSync(patch,stringify([
    {id:'ui-settings-models',name:'@deepseek-ai/dsh-client-ui-settings-models',config:{credentialOnboarding:false}},
    {id:'sandbox-policy',name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'danger-full-access',workspaceRoot,additionalWritableRoots:[vault]}},
    {id:'approval',name:'@deepseek-ai/dsh-user-approval',config:{policy:'never'}},
    {id:'agent-default-model',name:'@deepseek-ai/dsh-agent-default-model',config:{provider,model}},
    {id:'tool-present',name:'@deepseek-ai/dsh-tool-present'},
    {id:'ui-sidebar-browser',disabled:false},
    ...webSearchPatchEntries(process.env),
    providerPlugin,
  ]),{mode:0o600})
  stage='run-profile'
  syncSharedSkills({
    sharedSkillsDir: resolveSharedSkillsDir(process.env),
    dshHome: process.env.DSH_HOME || (process.env.AA_HOME ? join(process.env.AA_HOME, 'dsh') : undefined),
  })
  const ripgrepStatus=ensureRipgrepSupport({anchorPath:ANCHOR})
  app=await runProfile({environment:loadLayeredEnv('dsh'),profile:PROFILE,resolvedProfile:{profile,installAnchor:ANCHOR},patchFiles:[patch],args:['--no-open','--port','0']})
  const {ctx}=app,controller=ctx.get('sessionController')
  attachRipgrepSubprocessFallback(ctx,ripgrepStatus)
  try { emit({type:'dsh-web',url:ctx.get('connection').authenticatedUrl(`http://127.0.0.1:${ctx.get('webServer').port}`)}) } catch {}
  // Prefer Core's single-source slotted prompt compiler; fall back to local contract with hash warning when offline.
  const compiledPrompt = await resolveCompiledPlatformPrompt({
    hubUrl: process.env.ANYWHERE_HUB_URL,
    token: process.env.ANYWHERE_AGENT_TOKEN || process.env.ANYWHERE_CLIENT_TOKEN,
    role: 'agent',
    vault,
    scopes: ['workspace_sessions', 'all_user_sessions'],
  }).catch(() => ({ source: 'local-fallback', text: platformContract(vault, 'agent') }))
  ctx.effect(()=>ctx.systemPrompt.section({name:'anywhere-platform-contract',order:640,interpolate:false,text:compiledPrompt.text}), 'anywhere: platform contract')
  const mountedPluginMcp = new WeakSet()
  const mountOrdinaryPluginMcp = async (agent, pluginMcp) => {
    if (!pluginMcp || typeof pluginMcp.url !== 'string' || !pluginMcp.url || typeof pluginMcp.token !== 'string' || !pluginMcp.token) return
    if (mountedPluginMcp.has(agent)) return
    mountedPluginMcp.add(agent)
    try {
      const mcpClientMod = await import('@deepseek-ai/dsh-mcp-client')
      const serverName = typeof pluginMcp.serverName === 'string' && pluginMcp.serverName.trim() ? pluginMcp.serverName.trim() : 'aa'
      const cfg = {
        transport: 'streamable-http',
        serverName,
        url: pluginMcp.url,
        headers: { authorization: 'Bearer ' + pluginMcp.token },
        failOnStartupError: false,
        toolCallTimeoutMs: 120_000,
      }
      if (agent?.ctx && typeof agent.ctx.plugin === 'function') {
        const fiber = agent.ctx.plugin(mcpClientMod, cfg)
        if (fiber && typeof fiber.await === 'function') await fiber.await().catch(() => undefined)
      }
    } catch {
      // Fail-open on ordinary DSH sessions: native DSH tools continue unaffected.
    }
  }
  installVaultObserver(ctx,{root:vault,emit,requestObserve})
  await ctx.plugin(bridge,{hubUrl:'',token:'',onSessionEvent:(id,event)=>{
    if(event.type==='subagent/catalog'&&event.data?.childId){childParents.set(event.data.childId,id);emit({type:'subagent-linked',id,childId:event.data.childId,info:{label:event.data.label}})}
    emit({type:'session-event',id,event})
  },onAssistantStream:(id,frame)=>emit({type:'assistant-stream',id,frame})}).await()
  const pending=new NativeRequests({emit,owns:id=>owned.has(id)})
  // DSH's browser answerer precedes late listeners and holds the request. Our
  // platform is the human UI for these owned roots, so claim before forwarding.
  ctx.on('user-questions/request',(request,next)=>pending.question(request,next),{prepend:true})
  ctx.on('approval/request',(request,next)=>pending.approval(request,next),{prepend:true})
  ctx.on('subagent/start',info=>{const child=ctx.get('agents')?.get?.(info.id),parent=child?.session?.header?.parentSession;if(parent){childParents.set(info.id,parent);emit({type:'subagent-start',id:parent,childId:info.id,runId:info.runId,info})}})
  ctx.on('subagent/end',info=>{const parent=childParents.get(info.id);if(parent)emit({type:'subagent-end',id:parent,childId:info.id,runId:info.runId,info})})
  const nativeFor=sid=>{const id=bindings.get(sid);if(!id)throw new Error('E_DSH_SESSION_NOT_BOUND');return id}
  // Bounded subagent calls: a cold catalog read must not hang the inspector panel.
  const bounded=()=>{const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),15000);timer.unref?.();return{signal:controller.signal,done:()=>clearTimeout(timer)}}
  const shutdown=async()=>{if(stopping)return;stopping=true;pending.cancelAll();await app.shutdown.shutdown(0);if(process.connected)process.disconnect()}
  process.on('message',async message=>{
    if(message?.type==='vault-observation-result'&&typeof message.requestId==='string'){
      const p=pendingObserve.get(message.requestId)
      if(p){clearTimeout(p.timer);pendingObserve.delete(message.requestId);p.resolve(message)}
      return
    }
    if(message?.type==='shutdown'){await shutdown();return}
    if(message?.type!=='request'||stopping)return
    const p=message.params??{}
    try {
      let value
      if(message.method==='open'||message.method==='bind'){
        let sessionId=bindings.get(p.platformSessionId)||p.engineRef
        const sessionCwd=typeof p.cwd==='string'&&p.cwd!==''?canonicalizePath(p.cwd):p.cwd
        if(!sessionId)sessionId=(await controller.create({sessionId:randomUUID(),cwd:sessionCwd})).sessionId
        const {agent}=await controller.resolveAgent(sessionId)
        if(!agent)throw new Error('E_DSH_SESSION_NOT_FOUND')
        const wantModel=p.model||model
        const wantEffort=p.effort
        await controller.selectModel({sessionId,provider,model:wantModel,...(wantEffort?{reasoningEffort:wantEffort}:{})})
        selections.set(p.platformSessionId,{model:wantModel,...(wantEffort?{effort:wantEffort}:{})})
        const mode={read:'read-only',write:'workspace-write',full:'danger-full-access'}[p.mode??'full']
        if(!mode)throw new Error('E_DSH_PERMISSION_MODE')
        setSandboxMode(agent.session,mode)
        // DSH's `never` means reject every escalation, not auto-approve.
        // Full file access is the sandbox mode; other privileged tools still ask.
        setApprovalPolicy(agent.session,'ask')
        if(p.pluginMcp)await mountOrdinaryPluginMcp(agent,p.pluginMcp)
        if(hasModeIntent(p))applyDshMode(ctx,agent,p)
        const modeState=readDshModeState(ctx,agent)
        const contextWindow=readSessionContextWindow(agent,wantModel)
        bindings.set(p.platformSessionId,sessionId);owned.add(sessionId)
        value={engineRef:sessionId,role:'agent',runtime:'native-dsh',tools:agent.ctx.get('tools').definitions(agent).map(t=>t.name),...(modeState!==undefined?{planMode:modeState.active,modeId:modeState.modeId}:{}),...(contextWindow!==undefined?{contextWindow}:{})}
      }else if(message.method==='models'){
        const held=selections.get(p.platformSessionId)
        value={models:discovered.models.map(m=>({id:String(m.id),name:String(m.name??m.id),...(Number.isFinite(m.contextWindow)&&m.contextWindow>0?{contextWindow:Math.round(m.contextWindow)}:{}),...(Array.isArray(m.efforts)&&m.efforts.length?{efforts:m.efforts.map(e=>({id:String(e.id),name:String(e.name??e.id)}))}:{}),...(typeof m.defaultEffort==='string'?{defaultEffort:m.defaultEffort}:{})})),model:held?.model??model,...(held?.effort?{effort:held.effort}:{}),canSwitch:true,source:discovered.source}
      }else if(message.method==='configure'){
        const sessionId=nativeFor(p.platformSessionId)
        const held=selections.get(p.platformSessionId)??{model}
        const nextModel=p.model===null?model:(p.model??held.model)
        const nextEffort=p.effort===null?undefined:(p.effort??held.effort)
        let out={}
        if(p.model!==undefined||p.effort!==undefined){
          await controller.selectModel({sessionId,provider,model:nextModel,...(nextEffort?{reasoningEffort:nextEffort}:{})})
          selections.set(p.platformSessionId,{model:nextModel,...(nextEffort?{effort:nextEffort}:{})})
          const cw=lookupContextWindow(nextModel)
          out={model:nextModel,...(nextEffort?{effort:nextEffort}:{}),...(cw!==undefined?{contextWindow:cw}:{})}
        }
        const modeIntent=hasModeIntent(p)
        if(p.permissionMode!==undefined||modeIntent){
          const agent=await resolveLiveAgent(ctx,sessionId)
          if(agent){
            if(p.permissionMode!==undefined){
              const sbMode={read:'read-only',write:'workspace-write',full:'danger-full-access'}[p.permissionMode]
              if(!sbMode)throw new Error('E_DSH_PERMISSION_MODE')
              setSandboxMode(agent.session,sbMode)
              out={...out,permissionMode:p.permissionMode,hotSwitched:true}
            }
            if(modeIntent){
              const applied=applyDshMode(ctx,agent,p)
              if(applied!==undefined)out={...out,planMode:applied.planMode,modeId:applied.modeId,...(applied.hotSwitched?{hotSwitched:true}:{})}
            }
          }
        }
        value=out
      }else if(message.method==='commands.list'){
        const sessionId=typeof p.platformSessionId==='string'&&p.platformSessionId!==''?bindings.get(p.platformSessionId):undefined
        value=await listDshCommands({ctx,sessionId,cwd:typeof p.cwd==='string'&&p.cwd!==''?p.cwd:process.cwd(),isBotChat:false})
      }else if(message.method==='skills.list'){
        const sessionId=typeof p.platformSessionId==='string'&&p.platformSessionId!==''?bindings.get(p.platformSessionId):undefined
        value=await listDshSkills({ctx,sessionId,cwd:typeof p.cwd==='string'&&p.cwd!==''?p.cwd:process.cwd()})
      }else if(message.method==='plan.get'){
        const sessionId=nativeFor(p.platformSessionId)
        const agent=await resolveLiveAgent(ctx,sessionId)
        const modeState=agent?readDshModeState(ctx,agent):undefined
        value=modeState?{active:modeState.active,...(modeState.loggedActive!==undefined?{loggedActive:modeState.loggedActive}:{}),...(modeState.pending!==undefined?{pending:modeState.pending}:{}),modeId:modeState.modeId}:{active:false,modeId:'default'}
      }else if(message.method==='plan.set'){
        const sessionId=nativeFor(p.platformSessionId)
        const agent=await resolveLiveAgent(ctx,sessionId)
        if(!agent)throw Object.assign(new Error('E_DSH_SESSION_NOT_FOUND'),{code:'E_DSH_SESSION_NOT_FOUND'})
        const appliedPlan=setPlanState(ctx,agent,Boolean(p.active))
        if(!appliedPlan)throw Object.assign(new Error('E_DSH_PLAN_UNAVAILABLE'),{code:'E_DSH_PLAN_UNAVAILABLE'})
        const modeState=readDshModeState(ctx,agent)
        value={...appliedPlan,...(modeState?.modeId?{modeId:modeState.modeId}:{})}
      }else if(message.method==='commands.execute'){
        const sessionId=nativeFor(p.platformSessionId)
        const agent=await resolveLiveAgent(ctx,sessionId)
        value=await executeDshCommand({
          ctx,
          agent,
          sessionId,
          command:p.command,
          args:p.args,
          attachments:p.attachments,
          cwd:typeof p.cwd==='string'&&p.cwd!==''?p.cwd:process.cwd(),
          isBotChat:false,
          dispatchPrompt:async(line,atts)=>{
            await sendPromptWithAttachments({ctx,controller,sessionId,requestId:p.inputId||randomUUID(),text:line,attachments:atts})
          },
        })
      }else if(message.method==='send'){
        const sessionId=nativeFor(p.platformSessionId)
        const parsed=parseSlashInput(p.text??'')
        let handledCmd
        if(parsed){
          const agent=await resolveLiveAgent(ctx,sessionId).catch(()=>undefined)
          const cmdService=agent?resolvePresetService(ctx,agent,'commands'):undefined
          if(agent&&cmdService?.find?.(agent,parsed.name)){
            const cmdRes=await executeDshCommand({
              ctx,
              agent,
              sessionId,
              command:parsed.name,
              args:parsed.rawInput,
              attachments:p.attachments,
              cwd:typeof p.cwd==='string'&&p.cwd!==''?p.cwd:process.cwd(),
              isBotChat:false,
            })
            handledCmd={handledAsCommand:true,...cmdRes}
          }
        }
        value=handledCmd??(await sendPromptWithAttachments({
          ctx,
          controller,
          sessionId,
          requestId:p.inputId||randomUUID(),
          text:p.text??'',
          attachments:p.attachments,
        }))
      }
      // ── subagents (right-hand inspector panel): the native DSH catalog + continuation, same contract as host.mjs ──
      else if(message.method==='subagents.list'){
        const subagents=ctx.get('subagents')
        if(!subagents||typeof subagents.listDescendants!=='function')value={supported:false,subagents:[]}
        else{const carrier=bounded();try{const rows=await subagents.listDescendants(nativeFor(p.platformSessionId),carrier.signal);value={supported:true,subagents:mapSubagentDescendants(rows)}}catch{throw Object.assign(new Error('the runtime cannot list subagents'),{code:'E_SUBAGENT_UNAVAILABLE'})}finally{carrier.done()}}
      }
      else if(message.method==='subagents.prompt'){
        const subagents=ctx.get('subagents')
        if(!subagents||typeof subagents.prompt!=='function')throw subagentHostError({code:'subagent/service-unavailable'})
        const requestId=typeof p.requestId==='string'&&/^[0-9a-f-]{36}$/i.test(p.requestId)?p.requestId:randomUUID()
        const carrier=bounded()
        try{const receipt=await subagents.prompt(buildSubagentPromptRequest({parentSessionId:nativeFor(p.platformSessionId),childSessionId:p.childSessionId,text:p.text,delivery:p.delivery,requestId}),carrier.signal);value=receipt&&typeof receipt.messageId==='string'?{messageId:receipt.messageId}:{}}
        catch(error){throw subagentHostError(error)}
        finally{carrier.done()}
      }
      else if(message.method==='answer')value=pending.answer(nativeFor(p.platformSessionId),p.requestId,p.input)
      else if(message.method==='fork'){
        // Native session fork: DSH copies the exact prefix (up to `atSeq` when forking from a historical node,
        // or the latest completed-turn prefix otherwise) into a NEW ordinary session (same tree, same cwd).
        const sessionId=nativeFor(p.platformSessionId)
        let atSeq
        if(typeof p.upToAt==='number'||typeof p.upToTurn==='number'){
          let events
          const sessionQuery=ctx.get('sessionQuery')
          if(sessionQuery&&typeof sessionQuery.observeSession==='function'){
            const observed=await sessionQuery.observeSession(sessionId)
            try{
              events=Array.isArray(observed?.events)?[...observed.events]:undefined
            }finally{
              try{observed?.[Symbol.dispose]?.()}catch{}
              try{observed?.dispose?.()}catch{}
            }
          }
          if(!events){
            const liveAgent=await resolveLiveAgent(ctx,sessionId).catch(()=>undefined)
            const snap=liveAgent?.session?.snapshotEvents?.()
            if(Array.isArray(snap))events=snap
          }
          atSeq=resolveDshForkAtSeq(events,{
            ...(typeof p.upToAt==='number'?{upToAt:p.upToAt}:{}),
            ...(typeof p.upToTurn==='number'?{upToTurn:p.upToTurn}:{}),
            ...(typeof p.totalCompletedTurns==='number'?{totalCompletedTurns:p.totalCompletedTurns}:{}),
            ...(typeof p.historicalCut==='boolean'?{historicalCut:p.historicalCut}:{}),
          }).atSeq
        }
        const r=await controller.fork({sessionId,...(atSeq!==undefined?{atSeq}:{})})
        if(!r||typeof r.sessionId!=='string'||r.sessionId==='')throw Object.assign(new Error('fork returned no session id'),{code:'E_FORK_UNSUPPORTED'})
        value={forkRef:r.sessionId}
      }
      else if(message.method==='stop'){
        const sessionId=nativeFor(p.platformSessionId)
        const stopRes=await controller.cancel({sessionId})
        const agent=await resolveLiveAgent(ctx,sessionId).catch(()=>undefined)
        const stillRunning=Boolean(
          (typeof agent?.isRunning==='function'?agent.isRunning():undefined)
          ??(typeof agent?.state==='function'?agent.state()==='running':undefined)
          ??agent?.running,
        )
        value={...(stopRes&&typeof stopRes==='object'&&!Array.isArray(stopRes)?stopRes:{}),running:stillRunning}
      }
      else if(message.method==='ask.side'){
        const boundSid=typeof p.platformSessionId==='string'&&p.platformSessionId!==''?bindings.get(p.platformSessionId):undefined
        const targetSid=boundSid||(typeof p.engineRef==='string'&&p.engineRef!==''?p.engineRef:undefined)
        value=await askDshSideQuestion({
          ctx,
          sessionId:targetSid,
          question:p.question,
          timeoutMs:p.timeoutMs,
          maxReplyChars:p.maxReplyChars,
        })
      }
      else if(message.method==='state')value={nativeRequests:pending.snapshot(),runtime:'native-dsh',sessions:[...bindings.values()]}
      else throw new Error('E_DSH_UNKNOWN_COMMAND')
      emit({type:'response',id:message.id,value})
    }catch(error){
      const errMsg=error instanceof Error?error.message.slice(0,300):String(error).slice(0,300)
      const errDetails=error!==null&&typeof error==='object'&&error.details!==null&&typeof error.details==='object'&&!Array.isArray(error.details)?error.details:undefined
      console.error(JSON.stringify({level:'error',code:'E_DSH_COMMAND_FAILED',method:message.method,name:error instanceof Error?error.name:'Error',reason:errMsg,...(errDetails?{details:errDetails}:{})}))
      const code=mapDshCommandErrorCode(error,'E_DSH_COMMAND_FAILED')
      emit({type:'response',id:message.id,error:code,...(code!=='E_DSH_COMMAND_FAILED'&&errMsg&&errMsg!==code?{errorMessage:errMsg}:{}),...(code!=='E_DSH_COMMAND_FAILED'&&errDetails?{errorDetails:errDetails}:{})})
    }
  })
  process.once('disconnect',()=>void shutdown());process.once('SIGTERM',()=>void shutdown())
  emit({type:'ready',provider,model,role:'agent',runtime:'native-dsh',mcpTools:[]})
}catch(error){
  emit({type:'fatal',code:'E_DSH_BOOT',stage})
  console.error('E_DSH_BOOT',error instanceof Error?error.name:'Error')
  await app?.shutdown.shutdown(1);process.exitCode=1;if(process.connected)process.disconnect()
}
