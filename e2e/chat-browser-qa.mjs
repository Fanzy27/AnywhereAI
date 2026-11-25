// Real Core/embedded PG/WS/SSE + production Web in isolated Chrome. Own QA.
// Agent replies are scripted; this measures UI rendering, not model latency.
import { createRequire } from 'node:module'
import { createServer, request } from 'node:http'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { bootCore } from '../server/core/src/boot.ts'
import { startEmbedded } from '../server/core/src/db/embedded.ts'
import { Db } from '../server/core/src/db/pool.ts'
import { loadConfig } from '../server/core/src/config.ts'
import { createRootLogger } from '../server/core/src/util/logger.ts'
import { TestDevice } from '../server/core/test/helpers.ts'
const { chromium } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST)('playwright-core')
const root=mkdtempSync(join(tmpdir(),'aa-chat-ui-')), started=Date.now(), checks=[]
let pg,core,server,browser,dev
const check=async(name,fn)=>{const start=Date.now();try{await fn();checks.push({name,result:'PASS',ms:Date.now()-start})}catch(e){checks.push({name,result:'FAIL',ms:Date.now()-start,error:e.message});throw e}}
try {
  pg=await startEmbedded({dir:join(root,'pg')})
  const token='test-'+randomBytes(24).toString('hex'), log=createRootLogger({level:'silent'})
  core=await bootCore(loadConfig({AA_ADMIN_TOKEN:token,AA_DATA_DIR:join(root,'data'),AA_PORT:'0'}),log,new Db(pg.url,log),{tokenizer:false})
  const corePort=core.app.server.address().port
  const mime={'.js':'text/javascript','.css':'text/css','.html':'text/html','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf'}
  server=createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost')
    if(url.pathname.startsWith('/api/')||url.pathname==='/healthz') {
      const upstream=request({hostname:'127.0.0.1',port:corePort,path:req.url,method:req.method,headers:{...req.headers,host:'127.0.0.1:'+corePort}},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res)})
      upstream.on('error',()=>res.destroy());res.on('close',()=>upstream.destroy());req.pipe(upstream);return
    }
    try { const path=new URL('../web/dist',import.meta.url).pathname+(url.pathname==='/'?'/index.html':url.pathname);res.setHeader('content-type',mime[extname(path)]??'application/octet-stream');res.end(readFileSync(path)) }
    catch{res.writeHead(404);res.end()}
  })
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  browser=await chromium.launch({executablePath:process.env.AA_CHROME_BIN??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--no-proxy-server'],env:{PATH:process.env.PATH,HOME:root,TMPDIR:root}})
  const ctx=await browser.newContext({viewport:{width:1280,height:850}})
  await ctx.addInitScript(({token})=>{localStorage.setItem('aa.hub',JSON.stringify({url:location.origin,token}));localStorage.setItem('aa.settings.v1',JSON.stringify({onboardingDone:true,packApplied:true}))},{token})
  const page=await ctx.newPage(), errors=[];page.on('pageerror',e=>errors.push(e.message))
  const base='http://127.0.0.1:'+server.address().port
  await check('empty real chat has no fabricated Agent/session',async()=>{await page.goto(base+'/#/chat');await page.locator('.sidebar').waitFor();assert.equal(await page.locator('.onb').count(),0);assert.equal(await page.locator('.chat-scroll').count(),0);assert.equal(errors.length,0)})
  const code=await core.auth.createPairingCode({kind:'admin'},{role:'device'})
  const paired=await core.auth.pair({protocolVersions:['1.0'],pairingCode:code.pairingCode,device:{id:'qa',name:'UI test device',platform:'linux',os:{name:'linux'},app:{name:'test',version:'0'}},client:{kind:'node',version:'0'}},'127.0.0.1')
  dev=new TestDevice({wsUrl:`ws://127.0.0.1:${corePort}/api/v1/link`},paired.deviceToken,'qa')
  dev.agents=[{id:'chief',kind:'super',name:'QA Chief',state:'ready',engine:{runtime:'dsh',model:'test-model'},capabilities:{fork:'none',ask:['digest'],steer:false,queue:{supported:true,durable:false},withdraw:false,discover:false}}]
  await dev.connect();await dev.upsertSession('ses_ui',{agentId:'chief',title:'QA history',startedBy:'you'})
  let seq=0
  const append=async bodies=>dev.append('ses_ui',bodies.map(d=>({...d,sessionId:'ses_ui',agentPath:[],receivedAt:Date.now(),source:{streamId:'ui-test',seq:++seq}})))
  await append([{kind:'user_message',input:'history first',evidence:'conversation'},{kind:'turn_started'},...Array.from({length:250},(_,i)=>({kind:'text_delta',messageId:'history-text',text:'chunk '+i+' '})),{kind:'turn_ended',outcome:{kind:'completed'}}])
  await check('older history loads in chunks when the reader reaches the top',async()=>{
    await page.goto(base+'/#/chat/ses_ui');await page.reload();await page.locator('.chat-scroll').waitFor()
    // The window opens on the latest snapshot; the tail of the answer is visible without fetching everything.
    await page.getByText(/chunk 249/).waitFor()
    assert.ok((await page.locator('.cx-composer').textContent()).includes('test-model'))
    assert.equal(await page.locator('.cx-composer select').count(),0)
    // Older events are one cached chunk away: the top row asks for them, and one reveal brings the beginning back.
    await page.evaluate(() => { const s = document.querySelector('.chat-scroll'); if (s) { s.scrollTop = 0; s.dispatchEvent(new Event('scroll', { bubbles: true })) } })
    await page.getByText('history first',{exact:true}).waitFor({timeout:15000})
    assert.ok((await page.locator('[role=log]').innerText()).includes('chunk 0'))
    assert.equal(await page.getByRole('button',{name:/显示全部|展开全文/}).count(),0)
  })

  let metrics
  await check('streamed GFM/TeX retains completed DOM blocks and responsive frames',async()=>{
    const prefix='Stable paragraph for native streaming.\n\n| Name | Value |\n| --- | --- |\n| Alpha | 1 |\n\n$E=mc^2$\n\n[javascript link](javascript:alert(1))\n\n'
    await append([{kind:'turn_started'},{kind:'text_delta',messageId:'stream-text',text:prefix}])
    await page.getByText('Stable paragraph for native streaming.',{exact:true}).waitFor()
    await page.evaluate(()=>{window.qaStable=[...document.querySelectorAll('p')].find(n=>n.textContent==='Stable paragraph for native streaming.');window.qaFrames=[];window.qaFrameStart=performance.now();const tick=t=>{if(window.qaFrameStop)return;window.qaFrames.push(t);requestAnimationFrame(tick)};requestAnimationFrame(tick)})
    for(let i=0;i<180;i++){await append([{kind:'text_delta',messageId:'stream-text',text:`\n\nStream paragraph ${i}: **bold** and some plain text.\n\n`}]);await new Promise(r=>setTimeout(r,33))}
    await append([{kind:'turn_ended',outcome:{kind:'completed'}}]);await page.getByText('Stream paragraph 179:',{exact:false}).waitFor();await page.locator('.chat-caret').waitFor({state:'detached'})
    metrics=await page.evaluate(()=>{window.qaFrameStop=true;const f=window.qaFrames,ds=f.slice(1).map((t,i)=>t-f[i]).sort((a,b)=>a-b);return{samples:ds.length,p95FrameIntervalMs:ds[Math.floor(ds.length*.95)],maxFrameIntervalMs:Math.max(...ds),stableBlockPreserved:window.qaStable===([...document.querySelectorAll('p')].find(n=>n.textContent==='Stable paragraph for native streaming.')),unsafeLinkCount:document.querySelectorAll('a[href^="javascript:"]').length,tables:document.querySelectorAll('.chat-scroll table').length,formulae:document.querySelectorAll('.chat-scroll .katex').length}})
    console.log('METRICS',JSON.stringify(metrics));assert.ok(metrics.samples>100);assert.equal(metrics.stableBlockPreserved,true);assert.equal(metrics.unsafeLinkCount,0);assert.ok(metrics.tables>0);assert.ok(metrics.formulae>0);assert.ok(metrics.p95FrameIntervalMs<50,JSON.stringify(metrics));assert.equal(errors.length,0)
  })
  const answers=[]
  dev.handlers.set('node.session.answer',p=>{answers.push(p);setTimeout(()=>void append([{kind:'app_resolved',requestId:p.requestId,by:'user',answers:p.answers}]),5);return{sessionId:p.sessionId,requestId:p.requestId,accepted:true}})
  await check('late snapshot question keeps native multi choices and answer reaches real WS',async()=>{
    await append([{kind:'turn_started'},{kind:'app_request',type:'ask_user',requestKind:'question',requestId:'ui-question',persistent:true,questions:[{id:'choices',text:'Select native options',multi:true,allowOther:false,options:[{id:'alpha',label:'Alpha choice',hint:'Native hint'},{id:'beta',label:'Beta choice'}]}]},{kind:'turn_ended',outcome:{kind:'completed'}}])
    await page.reload();await page.getByText('Select native options',{exact:true}).waitFor()
    const form=page.getByRole('form',{name:'智能体在问你'});assert.equal(await form.getByRole('checkbox').count(),2);assert.equal(await form.getByText('其他…',{exact:true}).count(),0)
    await form.getByText('Alpha choice',{exact:true}).click();await form.getByText('Beta choice',{exact:true}).click();await form.getByRole('button',{name:'发送',exact:true}).click();await page.getByRole('form',{name:'智能体在问你'}).waitFor({state:'hidden'})
    assert.equal(answers.length,1);assert.deepEqual(JSON.parse(answers[0].answers.choices),['alpha','beta']);assert.equal(errors.length,0)
    await page.screenshot({path:new URL('./screenshots/chat-native-stream.png',import.meta.url).pathname})
  })
  await check('persisted native answer control renders the question and selection without JSON',async()=>{
    const input=JSON.stringify({kind:'answer_to_pending_question',tool:'ask_user',callId:'native-control-answer',questions:[{id:'vault-choice',question:'文档库要怎么处理？',options:[{label:'创建 Vault 目录',description:'Create the configured shared vault'},{label:'先不管文档'}],multiSelect:false}],answers:[{id:'vault-choice',selected:['创建 Vault 目录']}]})
    await append([{kind:'user_message',input,evidence:'conversation'}]);await page.reload()
    await page.locator('[role=log]').getByText('文档库要怎么处理？',{exact:true}).waitFor()
    const text=await page.locator('[role=log]').innerText()
    assert.ok(text.includes('创建 Vault 目录'));assert.ok(!text.includes('answer_to_pending_question'));assert.ok(!text.includes('"selected"'));assert.equal(errors.length,0)
  })
  globalThis.qaReport={checks,metrics,errors,limitations:['scripted Agent replies; no model latency measurement','headless Chrome on macOS; other platforms unverified']}
} catch(e){console.error(e.stack);process.exitCode=1}
finally {dev?.close();await browser?.close();server?.closeAllConnections();if(server)await new Promise(r=>server.close(r));await core?.stop();await pg?.stop();rmSync(root,{recursive:true,force:true});if(globalThis.qaReport)writeFileSync(new URL('./browser-results.json',import.meta.url),JSON.stringify({...globalThis.qaReport,totalMs:Date.now()-started},null,2));for(const c of checks)console.log(`${c.result} ${c.name} (${c.ms}ms)`);console.log('TOTAL',Date.now()-started,'ms')}
