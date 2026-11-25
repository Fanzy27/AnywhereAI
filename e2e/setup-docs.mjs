// Own first-run acceptance: real core/embedded PG and bundled web initialization over HTTP.
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { build } from '../web/node_modules/esbuild/lib/main.js'
import { startEmbedded } from '../server/core/src/db/embedded.ts'
import { bootCore } from '../server/core/src/boot.ts'
import { loadConfig } from '../server/core/src/config.ts'
import { Db } from '../server/core/src/db/pool.ts'
import { createRootLogger } from '../server/core/src/util/logger.ts'
const started=Date.now(), root=await mkdtemp(join(tmpdir(),'aa-setup-docs-')), rows=[], logs=[]
let pg,core
const secrets=[], requests=[]
const check=async(name,fn)=>{const t=Date.now();try{await fn();rows.push({name,status:'PASS',ms:Date.now()-t});console.log('PASS '+name)}catch(e){rows.push({name,status:'FAIL',detail:e.code??e.message});throw e}}
try{
 const out=await build({entryPoints:[new URL('../web/src/lib/setupDocs.ts',import.meta.url).pathname],bundle:true,format:'esm',platform:'node',write:false,logLevel:'silent'})
 const web=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'))
 const clientOut=await build({entryPoints:[new URL('../web/src/lib/api/client.ts',import.meta.url).pathname],bundle:true,format:'esm',platform:'node',write:false,logLevel:'silent'})
 const {HubClient}=await import('data:text/javascript;base64,'+Buffer.from(clientOut.outputFiles[0].text).toString('base64'))
 const admin='aa-admin-'+randomBytes(24).toString('base64url');secrets.push(admin)
 const log=createRootLogger({level:'info',destination:{write(line){logs.push(String(line));return true}}})
 pg=await startEmbedded({dir:join(root,'pg')});core=await bootCore(loadConfig({AA_DATA_DIR:join(root,'data'),AA_ADMIN_TOKEN:admin,AA_PORT:'0'}),log,new Db(pg.url,log),{tokenizer:false})
 const base='http://127.0.0.1:'+core.app.server.address().port
 const a=new HubClient({hub:()=>({url:base,token:admin})})
 const pair=async(scope)=>{const code=await a.post('/api/v1/pairing',{role:'client',scope});secrets.push(code.pairingCode);const p=await a.post('/api/v1/pair',{protocolVersions:['1.0'],pairingCode:code.pairingCode,device:{id:'setup-'+randomBytes(5).toString('hex'),name:'Setup test',platform:'linux',os:{name:'linux'},app:{name:'e2e',version:'0'}},client:{kind:'web',version:'0'}},{auth:false});secrets.push(p.deviceToken);return new HubClient({hub:()=>({url:base,token:p.deviceToken}),fetch:(url,opts)=>{requests.push(new URL(url).pathname);return fetch(url,opts)}})}
 const client=await pair('write'), read=await pair('read'), now=new Date(2026,10,20)
 await check('read token cannot initialize; transaction creates nothing',async()=>{await assert.rejects(web.initializeSetupDocs('general','zh',read,now),e=>e.code==='E_FORBIDDEN');assert.equal((await a.get('/api/v1/docs')).docs.length,0)})
 let result
 await check('fresh setup atomic commit + real home/nav approval + actual installation date',async()=>{result=await web.initializeSetupDocs('general','zh',client,now);assert.equal(result.created,result.documents.length);assert.equal(result.created,web.setupDocuments('general','zh',now).length);assert.equal(result.preserved,0);assert.ok(result.documents.some(d=>d.path==='journal/2026/11/2026-11-20'));const nav=result.documents.find(d=>d.path==='system/nav');for(const dir of ['inbox','journal','calendar','projects','people'])assert.ok(nav.body.includes('- '+dir+' '));assert.ok(result.documents.every(d=>d.revision===1));assert.ok(requests.includes('/api/v1/docs/approvals'),'approval endpoint exercised')})
 await check('repeat startup and preset change preserve every existing body/revision',async()=>{const home=result.documents.find(d=>d.path==='system/home');const again=await web.initializeSetupDocs('general','zh',client,now);assert.equal(again.created,0);assert.equal(again.preserved,result.created);const changed=await web.initializeSetupDocs('developer','en',client,now);assert.ok(changed.created>0);assert.deepEqual(changed.documents.find(d=>d.path==='system/home'),home)})
 await check('invalid preset rejected before any HTTP write',async()=>{const before=(await a.get('/api/v1/docs')).docs.length;await assert.rejects(web.initializeSetupDocs('bogus','zh',client,now),e=>e.code==='E_VALIDATION');assert.equal((await a.get('/api/v1/docs')).docs.length,before)})
 await check('captured pino output has no issued credential or pairing code',async()=>{for(const line of logs)for(const secret of secrets)assert.ok(!line.includes(secret))})
}catch(e){console.log('FAIL '+e.message);process.exitCode=1}
finally{
 await core?.stop();await pg?.stop()
 const leftovers=execFileSync('ps',['-axo','pid=,command='],{encoding:'utf8'}).split('\n').filter(l=>l.includes(root));assert.deepEqual(leftovers,[])
 await rm(root,{recursive:true,force:true})
 const result={totalMs:Date.now()-started,rows,cleanup:true,processLeftovers:leftovers};await writeFile(new URL('./setup-docs-results.json',import.meta.url),JSON.stringify(result,null,2)+'\n');console.table(rows.map(({name,status})=>({name,status})));console.log('TOTAL '+result.totalMs+'ms')
}
