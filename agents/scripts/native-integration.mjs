// Own isolated native DSH/Core/DeviceNode sockets integration; fake model only.
import {createServer} from 'node:http'
import {fork,execFileSync} from 'node:child_process'
import {mkdtemp,mkdir,cp,writeFile,rm,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
import {HostChannel} from '../runtime/channel.mjs'
import {createDshAdapter} from '../runtime/adapter.mjs'
import {DeviceNode} from '../../node/src/node.ts'
import {DraftEmitter} from '../../node/src/adapters/emitter.ts'
import {fileTokenStore} from '../../node/src/link/token-store.ts'
import {bootCore} from '../../server/core/src/boot.ts'
import {startEmbedded} from '../../server/core/src/db/embedded.ts'
import {Db} from '../../server/core/src/db/pool.ts'
import {loadConfig} from '../../server/core/src/config.ts'
import {createRootLogger} from '../../server/core/src/util/logger.ts'
import {fileURLToPath} from 'node:url'
import {randomBytes} from 'node:crypto'
const started=Date.now(); const rows=[]; const check=(name,detail)=>{rows.push({name,status:'PASS',detail}); console.log('PASS',name,detail)}
const source=fileURLToPath(new URL('../',import.meta.url))
const installed=process.env.AA_DSH_INSTALL
if(!installed)throw new Error('AA_DSH_INSTALL=<pinned DSH+DS-Bot dependency install> is required')
const baselineProcesses=new Set(execFileSync('ps',['-eo','pid,command'],{encoding:'utf8'}).split('\n').map(l=>l.trim().match(/^(\d+) /)?.[1]).filter(Boolean))
const root=await realpath(await mkdtemp(join(tmpdir(),'aa-native-real-')))
await mkdir(join(root,'runtime'));await cp(join(source,'runtime'),join(root,'runtime'),{recursive:true});
await cp(join(source,'dist'),join(root,'dist'),{recursive:true});await cp(join(source,'package.json'),join(root,'package.json'))
await import('node:fs/promises').then(fs=>fs.symlink(join(installed,'node_modules'),join(root,'node_modules'),'dir'))
for(const d of ['home','dsh','vault','workspace','outside'])await mkdir(join(root,d))
const guideBody='---\ntype: guide\ncreated: 2026-11-21\n---\n# Test guide\nUse the Markdown workspace.\n'
const reqs=[];let sequence=0
const provider=createServer(async(req,res)=>{
 let text='';for await(const c of req)text+=c;const body=JSON.parse(text||'{}');reqs.push(body)
 const msgs=body.messages??[];let triggerIndex=-1;for(let i=msgs.length-1;i>=0;i--)if(msgs[i].role==='user'&&/TRIGGER_/.test(JSON.stringify(msgs[i].content))){triggerIndex=i;break}const content=JSON.stringify(triggerIndex<0?msgs:msgs.slice(triggerIndex));let message={role:'assistant',content:'Native completed.'},reason='stop'
 if(content.includes('TRIGGER_QUESTION')&&!content.includes('ask-1')){message={role:'assistant',content:'Choose an option.',tool_calls:[{id:'ask-1',type:'function',function:{name:'ask_user_question',arguments:JSON.stringify({questions:[{id:'native-q1',question:'Pick native test',options:[{label:'Alpha',description:'A'},{label:'Beta',description:'B'}],multi_select:true}]})}}]};reason='tool_calls'}
 if(content.includes('TRIGGER_DOC')&&!content.includes('read-guide')){message={role:'assistant',content:'Reading the guide.',tool_calls:[{id:'read-guide',type:'function',function:{name:'read',arguments:JSON.stringify({file_path:join(root,'vault','AGENTS.md'),limit:2000})}}]};reason='tool_calls'}
 if(content.includes('TRIGGER_DOC')&&content.includes('read-guide')&&!content.includes('write-doc')){message={role:'assistant',content:'Writing Markdown.',tool_calls:[{id:'write-doc',type:'function',function:{name:'write',arguments:JSON.stringify({file_path:join(root,'vault','projects','native-fs.md'),content:'---\ntype: note\ntitle: Native fs\ncreated: 2026-11-21\n---\n# Native fs\nWritten through native tools.\n'})}}]};reason='tool_calls'}
 if(content.includes('TRIGGER_APPROVAL')&&!content.includes('write-outside')){message={role:'assistant',content:'Requesting work outside cwd.',tool_calls:[{id:'write-outside',type:'function',function:{name:'write',arguments:JSON.stringify({file_path:join(root,'outside','blocked.txt'),content:'Blocked write',sandbox_permissions:'danger-full-access',justification:'Verify native approval for this isolated test file.'})}}]};reason='tool_calls'}
 if(content.includes('TRIGGER_SUBAGENT')&&!content.includes('native-spawn')){message={role:'assistant',content:'Starting native child.',tool_calls:[{id:'native-spawn',type:'function',function:{name:'subagent',arguments:JSON.stringify({description:'Verify native child delivery',prompt:'NATIVE_CHILD_TASK: reply Native child delivered.'})}}]};reason='tool_calls'}
 if(content.includes('NATIVE_CHILD_TASK')){message={role:'assistant',content:'Native child delivered.'};reason='stop'}
 const data={id:'completion-'+sequence++,object:'chat.completion',created:1,model:'native-test',choices:[{index:0,message,finish_reason:reason}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}}
 if(body.stream){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({id:data.id,object:'chat.completion.chunk',choices:[{index:0,delta:message,finish_reason:null}]})+'\n\n');res.end('data: '+JSON.stringify({id:data.id,object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:reason}],usage:data.usage})+'\n\ndata: [DONE]\n\n')}
 else{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(data))}
})
await new Promise(r=>provider.listen(0,'127.0.0.1',r))
const port=provider.address().port;const messages=[];const logs=[]
const env={PATH:process.env.PATH,HOME:join(root,'home'),DSH_HOME:join(root,'dsh'),AA_HOME:root,AA_VAULT:join(root,'vault'),AA_DSH_ROLE:'agent',AA_MODEL_PROVIDER:'custom',AA_MODEL_ID:'native-test',AA_MODEL_PROTOCOL:'openai-completions',AA_MODEL_BASE_URL:`http://127.0.0.1:${port}/v1`,AA_MODEL_API_KEY:'mock-only'}
const child=fork(join(root,'runtime','host.mjs'),[],{cwd:join(root,'workspace'),env,execArgv:['--expose-internals'],stdio:['ignore','pipe','pipe','ipc']})
child.stdout.on('data',c=>logs.push(String(c)));child.stderr.on('data',c=>logs.push(String(c)))
let pg,core,node
const admin=randomBytes(32).toString('base64url')
const channel=new HostChannel(child,{onMessage:m=>messages.push(m),bootTimeoutMs:90000})
const wait=async(pred,label)=>{const end=Date.now()+30000;while(!await pred()){if(Date.now()>end)throw new Error(label);await new Promise(r=>setTimeout(r,350))}}
try{
 const ready=await channel.ready;assert.equal(ready.runtime,'native-dsh');assert.deepEqual(ready.mcpTools,[]);check('real ordinary DSH boot without DS-Bot',ready.provider)
 pg=await startEmbedded({dir:join(root,'postgres')})
 const log=createRootLogger({level:'debug',destination:{write(line){logs.push(line);return true}}})
 core=await bootCore(loadConfig({AA_DATA_DIR:join(root,'core-data'),AA_VAULT:join(root,'vault'),AA_ADMIN_TOKEN:admin,AA_HOST:'127.0.0.1',AA_PORT:'0',AA_RPC_TIMEOUT_MS:'10000'}),log,new Db(pg.url,log))
 const base='http://127.0.0.1:'+core.app.server.address().port
 const http=async(method,path,body)=>{const r=await fetch(base+path,{method,headers:{authorization:'Bearer '+admin,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});return{status:r.status,body:await r.json()}}
 const guideCommit=await http('POST','/api/v1/docs/commit',{session:'system',source:'human',lang:'zh',writes:[{path:'AGENTS.md',body:guideBody,base_revision:0}]});assert.equal(guideCommit.status,200,JSON.stringify(guideCommit.body))
 const pairing=(await http('POST','/api/v1/pairing',{role:'device',scope:'write'})).body
 const adapter=createDshAdapter({channel,DraftEmitter,role:'agent',model:'native-test',observeVault:async params=>{const result=await node.link.request('core.vault.observe',params);messages.push({type:'vault-result',result});return result}})
 const location=key=>({path:join(root,key),source:'env'})
 node=new DeviceNode({hubUrl:base.replace('http:','ws:')+'/api/v1/link',stateDir:join(root,'node'),homeDir:join(root,'home'),locations:{home:location('home'),vault:location('vault'),workspace:location('workspace'),shellData:location('shell')},store:fileTokenStore(join(root,'node','token.json')),device:{name:'Isolated native DSH',platform:'linux',os:{name:'test'},app:{name:'test',version:'0'}},agents:[{id:'dsh-test',name:'DSH',adapter}],discoveryIntervalMs:0,log:()=>{}})
 const paired=await node.link.pair(pairing.pairingCode);await node.start()
 await wait(()=>core.hub.isOnline(paired.deviceId),'device hello missing')
 const created=await http('POST','/api/v1/sessions',{deviceId:paired.deviceId,agentId:'dsh-test',cwd:join(root,'workspace'),writes:true})
 assert.equal(created.status,201,JSON.stringify(created.body));const sid=created.body.session.id
 check('real core REST pairing + DeviceNode WS + DSH session',sid)
 const snapshot=async()=>{const r=await http('GET','/api/v1/sessions/'+sid+'/snapshot');assert.equal(r.status,200,JSON.stringify(r.body));return r.body}
 const pending=async kind=>{let q;await wait(async()=>{const s=await snapshot();q=s.pendingRequestDetails.find(r=>r.kind===kind);return q},kind+' missing');return q}
 const sent=await http('POST','/api/v1/sessions/'+sid+'/messages',{text:'TRIGGER_QUESTION',when:'now',clientMessageId:'native-question-1'})
 assert.equal(sent.status,202,JSON.stringify(sent.body))
 const q=await pending('question');assert.notEqual(q.persistent,true);assert.deepEqual(q.questions[0].options.map(o=>o.id),['Alpha','Beta']);assert.equal(q.questions[0].multi,true)
 const answerCalls=channel.request.bind(channel);let actualAnswers=0;channel.request=async(method,p)=>{if(method==='answer')actualAnswers++;return answerCalls(method,p)}
 const answer={requestId:q.id,answers:{'native-q1':'["Alpha","Beta"]'},idempotencyKey:'native-question-answer-1'}
 assert.equal((await http('POST','/api/v1/sessions/'+sid+'/answers',answer)).status,202)
 await wait(()=>reqs.some(r=>JSON.stringify(r.messages).includes('selected')&&JSON.stringify(r.messages).includes('Beta')),'native answer missing')
 assert.equal((await http('POST','/api/v1/sessions/'+sid+'/answers',answer)).status,202)
 assert.equal(actualAnswers,1,'same key called device twice')
 const duplicate=await http('POST','/api/v1/sessions/'+sid+'/answers',{...answer,idempotencyKey:'native-question-answer-2'});if(duplicate.status!==409){rows.push({name:'immediate double answer must conflict',status:'FAIL',detail:JSON.stringify(duplicate)});process.exitCode=1}else check('immediate double answer must conflict','409')
 check('native multi question snapshot + REST answer + same-key replay','native selected Alpha+Beta')
 await wait(async()=>!(await snapshot()).pendingRequests.length,'question not resolved')
 const approval=await http('POST','/api/v1/sessions/'+sid+'/messages',{text:'TRIGGER_APPROVAL',when:'after_turn',clientMessageId:'native-approval-1'})
 assert.equal(approval.status,202)
 const a=await pending('approval');assert.equal(a.action,'write')
 assert.equal((await http('POST','/api/v1/sessions/'+sid+'/answers',{requestId:a.id,decision:'deny',idempotencyKey:'native-approval-deny-1'})).status,202)
 await wait(async()=>!(await snapshot()).pendingRequests.length,'approval not settled')
 check('real DSH approval → platform REST → native reject','outside-cwd write')
 const final=await snapshot();assert.ok(final.events.some(e=>e.kind==='app_resolved'))
 const seqs=final.events.map(e=>e.seq);for(let i=1;i<seqs.length;i++)assert.equal(seqs[i],seqs[i-1]+1)
 assert.equal(new Set(seqs).size,seqs.length)
 check('timeline dense ordering + app_resolved',seqs.length+' events')
 assert.ok(reqs.some(r=>JSON.stringify(r).includes(join(root,'vault'))),'model was not told Markdown path')
 check('system prompt contains actual Markdown workspace','native filesystem path');assert.ok(reqs[0].tools.some(t=>t.function?.name==='subagent'));assert.ok(reqs[0].tools.some(t=>t.function?.name==='ask_user_question'));assert.ok(!reqs[0].tools.some(t=>['create_bot','message_bot'].includes(t.function?.name)));check('native subagent and question tools; no Bot tools','standard DSH preset');const second=await http('POST','/api/v1/sessions',{deviceId:paired.deviceId,agentId:'dsh-test',cwd:join(root,'outside'),writes:false});assert.equal(second.status,201);assert.notEqual(second.body.session.engineRef,created.body.session.engineRef);check('two independent ordinary DSH root sessions','separate native refs')
 await mkdir(join(root,'vault','projects'),{recursive:true})
 const docTurn=await http('POST','/api/v1/sessions/'+sid+'/messages',{text:'TRIGGER_DOC',when:'after_turn',clientMessageId:'native-doc-1'});assert.equal(docTurn.status,202)
 await wait(async()=>{const d=await http('GET','/api/v1/docs/projects/native-fs');return d.status===200},'native Markdown write not committed')
 assert.ok(!(await snapshot()).events.some(e=>e.kind==='doc_written'),'observer-mirrored edits must not enter the chat timeline')
 check('native fs read guide + write Markdown → core commit (no chat receipt; docs history only)','projects/native-fs');await wait(async()=> (await snapshot()).session.state==='idle','document turn not idle');const childTurn=await http('POST','/api/v1/sessions/'+sid+'/messages',{text:'TRIGGER_SUBAGENT',when:'now',clientMessageId:'native-subagent-1'});assert.equal(childTurn.status,202);await wait(async()=>{const snap=await snapshot();return snap.events.some(e=>e.kind==='task_ended'&&e.status==='completed')&&snap.events.some(e=>e.kind==='text_delta'&&e.agentPath.length>0&&e.text.includes('Native child delivered.'))},'native child lifecycle or output missing');const children=(await snapshot()).events;const starts=children.filter(e=>e.kind==='task_started'),ends=children.filter(e=>e.kind==='task_ended');assert.equal(starts.length,1,'child catalog/start duplicated task');assert.equal(ends.length,1);assert.equal(starts[0].taskId,ends[0].taskId);assert.equal(children.filter(e=>e.kind==='session_linked').length,1);assert.ok(!children.some(e=>e.kind==='notice'&&['E_DSH_STREAM_GAP','E_DSH_STREAM_MISMATCH'].includes(e.code)));check('real native subagent execution and parent delivery','one start/end; child text with agentPath');assert.ok(!logs.some(line=>line.includes(admin)||line.includes(paired.deviceToken)||line.includes(pairing.pairingCode)),'issued credential leaked into captured logs');check('captured log secret redaction','issued credentials absent')
}catch(e){console.error('FAIL',e.stack);console.error('DOC DEBUG',JSON.stringify(messages.filter(m=>m.type==='vault-observation'||m.type==='vault-result'||m.type==='status'||m.type==='session-event'&&['tool/result','tool/call'].includes(m.event.type)).slice(-12)).replaceAll(root,'<TMP>').slice(-6000));console.error('VAULT DEBUG',JSON.stringify(core?.vault?.diagnostics?.()));rows.push({name:'native integration',status:'FAIL',detail:e.message});process.exitCode=1}
finally{await node?.stop();await channel.dispose();await core?.stop();await pg?.stop();await new Promise(r=>provider.close(r));const remaining=execFileSync('ps',['-eo','pid,command'],{encoding:'utf8'}).split('\n').filter(l=>l.includes(root)&&!/ps -eo/.test(l)&&!baselineProcesses.has(l.trim().match(/^(\d+) /)?.[1]));assert.deepEqual(remaining,[],'runtime/Postgres process remains');await rm(root,{recursive:true,force:true});assert.throws(()=>process.kill(child.pid,0),{code:'ESRCH'});check('cleanup','host ESRCH; temp removed; embedded PG stopped');if(rows.some(r=>r.status==='FAIL'))process.exitCode=1;console.table(rows);console.log('Total runtime ms',Date.now()-started)}
