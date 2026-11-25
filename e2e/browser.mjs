// Own supplementary UI acceptance. Real deployed core + isolated Chrome + real DeviceNode/fake CLI.
import assert from 'node:assert/strict'
import { fork, execFileSync } from 'node:child_process'
import { mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const started=Date.now(),base=process.env.AA_E2E_BASE_URL??'http://127.0.0.1:18788'
const {adminToken,clientToken}=JSON.parse(readFileSync(process.env.AA_E2E_CREDENTIALS_FILE,'utf8'))
const tools=readFileSync(new URL('./browser-tools-path.txt',import.meta.url),'utf8').trim()
const {chromium}=createRequire(join(tools,'package.json'))('playwright-core')
const root=mkdtempSync(join(tmpdir(),'aa-ui-e2e-'))
for(const dir of ['home','claude','codex','dsh','node-state','aa-home','vault','workspace','shell'])mkdirSync(join(root,dir))
let child,browser,deviceId,id=0,sessionId;const pending=new Map(),rows=[],logs=[],secrets=[adminToken,clientToken]
const wait=async(fn,label)=>{const until=Date.now()+20000;while(!await fn()){if(Date.now()>until)throw new Error('timeout '+label);await new Promise(r=>setTimeout(r,50))}}
const control=(command,payload={})=>new Promise((resolve,reject)=>{const n=++id;pending.set(n,{resolve,reject});child.send({id:n,command,payload})})
const http=async(method,path,body,token=clientToken)=>{const r=await fetch(base+path,{method,headers:{authorization:'Bearer '+token,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});assert.ok(r.ok,'HTTP '+r.status+' '+path);return r.json()}
const check=async(name,fn)=>{const t=Date.now();await fn();rows.push({name,status:'PASS',ms:Date.now()-t});console.log('PASS '+name)}
try{
 await check('real remote pairing + isolated DeviceNode',async()=>{
  const code=await http('POST','/api/v1/pairing',{role:'device',scope:'write'},adminToken);secrets.push(code.pairingCode)
  child=fork(fileURLToPath(new URL('./device-worker.mjs',import.meta.url)),[],{cwd:root,execArgv:['--experimental-strip-types'],env:{PATH:process.env.PATH,HOME:join(root,'home'),CLAUDE_CONFIG_DIR:join(root,'claude'),CODEX_HOME:join(root,'codex'),DSH_HOME:join(root,'dsh'),TMPDIR:root},stdio:['ignore','pipe','pipe','ipc']})
  child.stdout.on('data',b=>logs.push(String(b)));child.stderr.on('data',b=>logs.push(String(b)));child.on('message',m=>{if(m.event==='log')logs.push(m.line);const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result)}})
  const paired=await control('init',{root,code:code.pairingCode,hubUrl:base.replace('http:','ws:')+'/api/v1/link'});deviceId=paired.deviceId;secrets.push(paired.deviceToken)
  await wait(async()=> (await http('GET','/api/v1/devices')).devices.find(d=>d.id===deviceId)?.online,'node online')
 })
 browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--no-proxy-server'],env:{PATH:process.env.PATH,HOME:join(root,'home'),TMPDIR:root}})
 const context=await browser.newContext({viewport:{width:1440,height:1000}}),page=await context.newPage()
 page.on('pageerror',e=>logs.push(e.message))
 await check('settings UI tests and saves real same-origin connection',async()=>{
  await page.goto(base+'/#/settings/server');await page.locator('#hub-url').fill('/');await page.locator('#hub-token').fill(clientToken)
  await page.getByRole('button',{name:/测试连接|Test connection/}).click();await page.getByRole('status').filter({hasText:/令牌有效|Token accepted/}).waitFor()
  await page.getByRole('button',{name:/保存并连接|Save and connect/}).click();assert.equal(await page.locator('#hub-token').inputValue(),'')
 })
 await check('new session UI requires cwd and opens real write lease',async()=>{
  await page.goto(base+'/#/chat');await page.getByRole('button',{name:/Fake Claude/}).first().click()
  const create=page.getByRole('button',{name:/新建并打开|Create and open/});await create.waitFor();assert.equal(await create.isDisabled(),true)
  await page.locator('#chat-new-cwd').fill(join(root,'workspace'));await create.click()
  await wait(()=>page.url().includes('/chat/ses_'),'new session route');sessionId=page.url().split('/chat/')[1]
  assert.equal((await http('GET','/api/v1/sessions/'+sessionId)).session.writes,true)
 })
 await check('real message + approval UI and late snapshot',async()=>{
  await page.locator('textarea.chat-input').fill('NEEDTOOL browser');await page.getByRole('button',{name:/^发送$|^Send$/}).click()
  await page.locator('.cx-approval').waitFor()
  const second=await context.newPage();await second.goto(base+'/#/chat/'+sessionId);await second.locator('.cx-approval').waitFor();assert.ok((await second.locator('.cx-approval button').allTextContents()).some(t=>/Allow|允许/.test(t)))
  await page.locator('.cx-approval button').first().click();await page.getByText('final:approved',{exact:true}).waitFor();await second.getByText('final:approved',{exact:true}).waitFor()
  const snap=await http('GET','/api/v1/sessions/'+sessionId+'/snapshot');assert.deepEqual(snap.events.map(e=>e.seq),snap.events.map((_,i)=>i+1));assert.equal(snap.events.filter(e=>e.kind==='app_resolved').length,1)
  mkdirSync(new URL('./screenshots/',import.meta.url),{recursive:true});await page.screenshot({path:fileURLToPath(new URL('./screenshots/remote-chat.png',import.meta.url)),fullPage:true});await second.close()
 })
 await check('archive UI confirms server and releases write lease',async()=>{
  await page.locator('.chat-menu-wrap button').first().click()
  await page.getByRole('menuitem',{name:/归档这个会话|Archive/}).click();await wait(async()=> (await http('GET','/api/v1/sessions/'+sessionId)).session.state==='archived','archive')
  assert.equal((await control('status',{sessionId,cwd:join(root,'workspace')})).lease,undefined)
 })
 for(const line of logs)for(const s of secrets)assert.ok(!line.includes(s),'secret-free captured logs')
}catch(error){let detail=error.stack??String(error);for(const s of secrets)detail=detail.replaceAll(s,'<secret>');rows.push({name:'UI continuation',status:'FAIL',detail});process.exitCode=1;console.log('FAIL '+detail)}
finally{
 if(child?.connected){await control('shutdown');await wait(()=>child.exitCode!==null||child.signalCode!==null,'worker cleanup')}
 await browser?.close();if(deviceId)await http('POST','/api/v1/devices/'+deviceId+'/revoke',{},adminToken)
 const remains=execFileSync('ps',['-axo','pid=,command='],{encoding:'utf8'}).split('\n').filter(line=>line.includes(root))
 assert.deepEqual(remains,[],'no browser/worker/fake CLI process remains')
 rmSync(root,{recursive:true,force:true})
 const result={totalMs:Date.now()-started,rows,sessionId,capturedLogs:logs.length,processLeftovers:remains,cleanup:true};writeFileSync(new URL('./browser-results.json',import.meta.url),JSON.stringify(result,null,2)+'\n');console.log('TOTAL '+result.totalMs+'ms PASS '+rows.filter(r=>r.status==='PASS').length+' FAIL '+rows.filter(r=>r.status==='FAIL').length)
}
