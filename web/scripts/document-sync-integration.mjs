// Real Core/embedded PG and in-memory esbuild imports of production Web modules.
// Temporary dirs, no active sessions and no model requests.
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeEnv, stopShared, waitFor } from '../../server/core/test/helpers.ts'
const here=dirname(fileURLToPath(import.meta.url)),storage=new Map()
globalThis.localStorage={getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}
globalThis.window=new EventTarget()
const out=await build({stdin:{contents:"export {docSync} from './src/features/live/docSync';export {setHub} from './src/lib/api/hub';export {DocumentStream} from './src/lib/api/documentStream';export {HubClient} from './src/lib/api/client';export {fetchSseSource} from './src/lib/api/stream'",resolveDir:join(here,'..'),sourcefile:'document-sync-test.ts'},bundle:true,format:'esm',write:false,platform:'node',logLevel:'silent'})
const {docSync,setHub,DocumentStream,HubClient,fetchSseSource}=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'))
const root=await mkdtemp(join(tmpdir(),'aa-web-library-')),env=await makeEnv({AA_DATA_DIR:join(root,'data')})
const body=text=>`---\ntype: note\ncreated: 2026-11-22\n---\n# Shared\n\n${text}\n`
let stop,stream
const rows=[],check=name=>rows.push({check:name,result:'PASS'}),start=Date.now()
try{
 const web=await env.pairDevice('web-library','client','write');setHub({url:env.base,token:web.token})
 const client=new HubClient({hub:()=>({url:env.base,token:web.token})})
 const commit=async(path,text,revision=0)=>{const r=await env.http('POST','/api/v1/docs/commit',{token:web.token,body:{session:'ui',lang:'en',writes:[{path,body:text,base_revision:revision}]}});assert.equal(r.body.ok,true,JSON.stringify(r.body));return r.body}
 await commit('projects/shared',body('original'))
 const local=new Map([['projects/shared',body('stale accepted cache')]])
 docSync.attach({putLocal:(p,b)=>b===undefined?local.delete(p):local.set(p,b),bodyOf:p=>local.get(p),paths:()=>[...local.keys()],lang:()=> 'en',toast:()=>{},t:k=>k})
 stop=docSync.startLibrary();await waitFor(()=>docSync.state.hydrated&&local.get('projects/shared')===body('original'));assert.equal(docSync.state.conflicts,null)
 check('整库启动覆盖干净旧缓存，无错误冲突')
 const t0=Date.now();await commit('projects/shared',body('from another client'),1);await waitFor(()=>local.get('projects/shared')===body('from another client'))
 check('无活动会话仍实时接收其他端更新 ('+(Date.now()-t0)+'ms)')
 await commit('projects/new/nested',body('new path'));await waitFor(()=>local.has('projects/new/nested'));check('远端多段新文档实时进入前端')
 const pending=body('invalid local draft').replace('created: 2026-11-22','created: 2026-99-99');local.set('projects/shared',pending);docSync.push('projects/shared',pending)
 await waitFor(()=>docSync.state.issues!==null);await commit('projects/shared',body('new accepted remote'),2);await waitFor(()=>docSync.state.conflicts?.some(c=>c.path==='projects/shared'));assert.equal(local.get('projects/shared'),pending)
 check('真实校验失败草稿保留，远端更新触发冲突')
 stop();docSync.reset();local.clear();stop=docSync.startLibrary();await waitFor(()=>docSync.state.hydrated&&docSync.state.unsynced.includes('projects/shared'));assert.equal(local.get('projects/shared'),pending)
 check('刷新后恢复未提交正文及冲突')
 await docSync.resolveConflicts({'projects/shared':'useServer'});assert.equal(local.get('projects/shared'),body('new accepted remote'));check('选服务器版本后草稿解除')
 const wbBody=title=>`---\ntype: workbench\ncreated: 2026-11-22\n---\n# ${title}\n\n## main\n\n### 待办\n\n\`\`\`widget\ntodos\n\`\`\`\n`
 const initHome=wbBody('Server Home')
 const ap0=await env.http('POST','/api/v1/docs/approvals',{token:web.token,body:{session:'ui',items:[{path:'system/home',body:initHome}]}})
 const cHome0=await env.http('POST','/api/v1/docs/commit',{token:web.token,body:{session:'ui',lang:'zh',approvalToken:ap0.body.token,writes:[{path:'system/home',body:initHome,base_revision:0}]}})
 assert.equal(cHome0.body.ok,true)
 await waitFor(()=>local.get('system/home')===initHome)
 const myHome=wbBody('My Local Home');local.set('system/home',myHome);docSync.push('system/home',myHome)
 await waitFor(()=>docSync.state.approval?.path==='system/home')
 const serverHome2=wbBody('Newer Server Home')
 const ap1=await env.http('POST','/api/v1/docs/approvals',{token:web.token,body:{session:'ui',items:[{path:'system/home',body:serverHome2}]}})
 const cHome1=await env.http('POST','/api/v1/docs/commit',{token:web.token,body:{session:'ui',lang:'zh',approvalToken:ap1.body.token,writes:[{path:'system/home',body:serverHome2,base_revision:1}]}})
 assert.equal(cHome1.body.ok,true)
 stop();docSync.reset();local.clear();stop=docSync.startLibrary()
 await waitFor(()=>docSync.state.hydrated&&docSync.state.conflicts?.some(c=>c.path==='system/home'))
 await docSync.resolveConflicts({'system/home':'upload'})
 assert.equal(docSync.state.conflicts,null)
 assert.ok(!docSync.state.unsynced.includes('system/home'))
 assert.equal((await env.http('GET','/api/v1/docs/item/system%2Fhome',{token:web.token})).body.body,myHome)
 check('system/home 冲突选「上传我的版本」自动完成审批并解除冲突')
 const changes=[],sources=[]
 stream=new DocumentStream({client,after:(await client.get('/api/v1/docs/sync')).asOfSeq,onChange:c=>changes.push(c),source:url=>{assert.ok(!url.includes(web.token));const s=fetchSseSource(url);sources.push(s);return s}})
 stream.start();await waitFor(()=>sources.length===1);await commit('projects/resume',body('first'));await waitFor(()=>changes.length===1)
 sources[0].close();sources[0].onerror?.({});await commit('projects/resume',body('second'),1);await commit('projects/resume',body('third'),2);await waitFor(()=>changes.length===3)
 assert.deepEqual(changes.map(c=>c.revision),[1,2,3]);assert.equal(new Set(changes.map(c=>c.seq)).size,3);check('SSE 实断后 cursor 补发恰好一次')
 const del=await env.http('POST','/api/v1/docs/commit',{token:web.token,body:{session:'ui',lang:'en',deletes:[{path:'projects/new/nested',base_revision:1}]}});assert.equal(del.body.ok,true);await waitFor(()=>!local.has('projects/new/nested'));check('删除实时移除前端正文')
 assert.equal((await env.http('GET','/api/v1/sessions')).body.sessions.length,0);check('全测试没有创建会话')
 assert.ok(!env.logs.some(l=>l.includes(web.token)));check('捕获日志不含客户端令牌')
 console.table(rows);console.log(`${rows.length} PASS / 0 FAIL; runtime=${Date.now()-start}ms`)
}catch(error){console.table([...rows,{check:error.message,result:'FAIL'}]);process.exitCode=1;console.error(error.stack?.split('\n').slice(0,4).join('\n'))}
finally{stop?.();stream?.stop();docSync.reset();await env.close();await stopShared();await rm(root,{recursive:true,force:true})}
