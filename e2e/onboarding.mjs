// Own first-run HTTP acceptance: shipped packs, real embedded PG + core, real web client loaded in memory.
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { bootCore } from '../server/core/src/boot.ts'
import { startEmbedded, createDatabase } from '../server/core/src/db/embedded.ts'
import { Db } from '../server/core/src/db/pool.ts'
import { loadConfig } from '../server/core/src/config.ts'
import { createRootLogger } from '../server/core/src/util/logger.ts'
const { build } = createRequire(new URL('../web/package.json', import.meta.url))('esbuild')
const load = async rel => { const r = await build({entryPoints:[fileURLToPath(new URL(rel, import.meta.url))], bundle:true, write:false, format:'esm', platform:'node',logLevel:'silent'});return import('data:text/javascript;base64,'+Buffer.from(r.outputFiles[0].text).toString('base64')) }
const started=Date.now(), root=realpathSync(mkdtempSync(join(tmpdir(),'aa-onboarding-'))), rows=[],logs=[],secrets=[],cores=[]
const check=async(name,fn)=>{const t=Date.now();try{await fn();rows.push({name,status:'PASS',ms:Date.now()-t})}catch(e){let message=e.message;for(const s of secrets)message=message.replaceAll(s,'<secret>');rows.push({name,status:'FAIL',ms:Date.now()-t,detail:message});process.exitCode=1}console.log(rows.at(-1).status+' '+name+(rows.at(-1).detail?' '+rows.at(-1).detail:''))}
let pg,n=0
try {
 const Setup=await load('../web/src/lib/setupDocs.ts'), C=await load('../web/src/lib/api/client.ts'), D=await load('../web/src/lib/api/docBackend.ts')
 pg=await startEmbedded({dir:join(root,'pg')})
 const fresh=async()=>{const data=join(root,'data-'+(++n));mkdirSync(data);const token='aa-admin-'+randomBytes(24).toString('base64url');secrets.push(token);const log=createRootLogger({level:'info',destination:{write(line){logs.push(line)}}});const url=await createDatabase(pg.url,'setup_'+n);const cfg=loadConfig({AA_HOST:'127.0.0.1',AA_PORT:'0',AA_DATA_DIR:data,AA_ADMIN_TOKEN:token,AA_LOG_LEVEL:'info'});const core=await bootCore(cfg,log,new Db(url,log),{tokenizer:false});cores.push(core);const base='http://127.0.0.1:'+core.app.server.address().port;const client=new C.HubClient({hub:()=>({url:base,token})});return {core,client,base,token}}
 const day=new Date('2026-12-03T12:00:00Z')
 for(const pack of ['general','researcher','student','developer'])await check('fresh '+pack+' pack: valid nav, real approval, atomic commit and read-back',async()=>{
  const {core,client}=await fresh();const r=await Setup.initializeSetupDocs(pack,'en',client,day);assert.equal(r.created,Setup.setupDocuments(pack,'en',day).length);assert.equal(r.preserved,0);assert.equal(r.documents.length,r.created);assert.ok(r.documents.some(d=>d.path==='system/nav'&&d.body.includes('## core')));assert.ok(r.documents.some(d=>d.path==='journal/2026/12/2026-12-03'));assert.ok(r.documents.every(d=>/^created: 2026-12-03$/m.test(d.body)));assert.equal((await core.db.query('SELECT count(*)::int n FROM changesets')).rows[0].n,1);await core.stop()
 })
 await check('rerun preserves user home/nav/content and makes zero revisions',async()=>{
  const {core,client}=await fresh();const r=await Setup.initializeSetupDocs('general','zh',client,day);const backend=D.createHttpBackend(client);const p='notes/start';const original=await backend.get(p);const custom=original.body+'\n用户已经编辑。\n';assert.equal((await backend.commit({path:p,body:custom,baseRevision:original.revision,lang:'zh'})).ok,true);const before=(await core.db.query('SELECT count(*)::int n FROM document_revisions')).rows[0].n;const again=await Setup.initializeSetupDocs('general','en',client,day);assert.equal(again.created,0);assert.equal(again.preserved,r.documents.length);assert.equal((await backend.get(p)).body,custom);assert.equal((await core.db.query('SELECT count(*)::int n FROM document_revisions')).rows[0].n,before);await core.stop()
 })
 await check('lost commit response stays unknown; explicit resume observes applied batch exactly once',async()=>{
  const {core,base,token,client}=await fresh();let dropped=false,posts=0;const lossy=new C.HubClient({hub:()=>({url:base,token}),fetch:async(url,opts)=>{const response=await fetch(url,opts);if(opts.method==='POST'&&String(url).endsWith('/docs/commit')){posts++;if(response.ok&&!dropped){dropped=true;await response.text();throw new Error('network dropped after persisted commit')}}return response}});await assert.rejects(Setup.initializeSetupDocs('general','en',lossy,day),e=>e.code==='E_OUTCOME_UNKNOWN');assert.equal(posts,2);const resumed=await Setup.initializeSetupDocs('general','en',client,day);assert.equal(resumed.created,0);assert.equal((await core.db.query('SELECT count(*)::int n FROM changesets')).rows[0].n,1);await core.stop()
 })
 await check('concurrent first-run base 0 conflict preserves winner and installs no partial pack',async()=>{
  const {core,base,token}=await fresh();let raced=false;const client=new C.HubClient({hub:()=>({url:base,token}),fetch:async(url,opts)=>{if(opts.method==='POST'&&String(url).endsWith('/docs/commit')&&!raced){raced=true;const body='---\ntype: guide\ncreated: 2026-12-03\n---\n# Winner\n';const r=await fetch(base+'/api/v1/docs/commit',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({session:'ui',lang:'en',writes:[{path:'AGENTS.md',body,base_revision:0}]})});assert.ok(r.ok)}return fetch(url,opts)}});await assert.rejects(Setup.initializeSetupDocs('general','en',client,day),e=>e.code==='E_CONFLICT');assert.equal((await core.db.query('SELECT count(*)::int n FROM documents')).rows[0].n,1);assert.ok((await core.db.query('SELECT body FROM documents')).rows[0].body.includes('Winner'));await core.stop()
 })
 await check('no configured hub cannot complete setup; captured logs contain no issued secrets',async()=>{const client=new C.HubClient({hub:()=>null});await assert.rejects(Setup.initializeSetupDocs('general','en',client,day),e=>e.code==='E_UNAUTHENTICATED');assert.ok(logs.length>0);for(const line of logs)for(const secret of secrets)assert.ok(!line.includes(secret))})
}finally{
 for(const core of cores)await core.stop().catch(()=>{});await pg?.stop();const leftovers=execFileSync('ps',['-axo','pid=,command='],{encoding:'utf8'}).split('\n').filter(line=>line.includes(root));assert.deepEqual(leftovers,[]);rmSync(root,{recursive:true,force:true});const result={rows,totalMs:Date.now()-started,cleanup:true,processLeftovers:leftovers,capturedLogs:logs.length};writeFileSync(new URL('./onboarding-results.json',import.meta.url),JSON.stringify(result,null,2)+'\n');console.table(rows.map(({name,status,ms})=>({check:name,status,ms})));console.log('TOTAL '+result.totalMs+'ms PASS '+rows.filter(r=>r.status==='PASS').length+' FAIL '+rows.filter(r=>r.status==='FAIL').length)
}
