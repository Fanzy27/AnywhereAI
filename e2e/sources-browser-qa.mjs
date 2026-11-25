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
const root=mkdtempSync(join(tmpdir(),'aa-sources-ui-')), started=Date.now(), checks=[]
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
  const sent=[],errorsSeen=[];page.on('request',r=>{if(r.method()==='POST'&&r.url().includes('/sources'))sent.push({url:r.url(),body:r.postData()??''})})
  const fixtures=join(root,'fixtures');await import('node:fs').then(fs=>fs.mkdirSync(fixtures))
  const record='Synthetic selected group body',hidden='Synthetic unselected private body'
  const group={chatlab:{version:'0.0.2'},meta:{name:'Project group',platform:'wechat',type:'group',groupId:'group-test'},messages:[{sender:'test-sender',timestamp:1763632800,type:0,content:record,platformMessageId:'18446744073709551615'}]}
  const person={chatlab:{version:'0.0.2'},meta:{name:'Private contact',platform:'wechat',type:'private',groupId:'private-test'},messages:[{sender:'test-contact',timestamp:1763632800,type:0,content:hidden,platformMessageId:'private-1'}]}
  const groupPath=join(fixtures,'group.json'),personPath=join(fixtures,'person.json');writeFileSync(groupPath,JSON.stringify(group));writeFileSync(personPath,JSON.stringify(person))
  const api=async(method,path,body,tok=token)=>{const r=await fetch('http://127.0.0.1:'+corePort+path,{method,headers:{authorization:'Bearer '+tok,...body?{'content-type':'application/json'}:{}},...body?{body:JSON.stringify(body)}:{}});return{status:r.status,body:await r.json()}}
  let sourceId, ingestToken
  await check('left lists configured sources only; cancel creates nothing; no abstract name input',async()=>{
    await page.goto(base+'/?lang=zh#/sources');await page.locator('.sources-workspace').waitFor()
    assert.equal(await page.locator('.sources-connection').count(),0)
    assert.equal(await page.locator('.sources-service-picker').count(),0)
    await page.locator('.sources-add').click();await page.locator('.sources-setup').waitFor()
    assert.equal(await page.locator('#source-name').count(),0)
    assert.equal(await page.getByRole('button',{name:'完成配置并添加',exact:true}).isDisabled(),true)
    await page.locator('.sources-actions').getByRole('button',{name:'取消',exact:true}).click()
    assert.equal((await api('GET','/api/v1/sources')).body.sources.length,0)
  })
  await check('file discovery uses metadata only; pick group/contact and per-group note before creating',async()=>{
    await page.locator('.sources-add').click()
    await page.getByRole('button',{name:/导入历史记录/}).click()
    await page.locator('.sources-setup input[type=file]').setInputFiles([groupPath,personPath])
    await page.locator('.sources-target').filter({hasText:'Project group'}).waitFor()
    const unselected=page.locator('.sources-target').filter({hasText:'Private contact'});await unselected.locator('input[type=checkbox]').uncheck()
    await page.locator('.sources-target').filter({hasText:'Project group'}).locator('textarea').fill('Focus on project deadlines; ignore casual chat.')
    const previews=sent.filter(r=>r.url.endsWith('/preview'));assert.ok(previews.length>=2);assert.ok(previews.every(r=>!r.body.includes(record)&&!r.body.includes(hidden)))
    await page.getByRole('button',{name:'完成配置并添加',exact:true}).click()
    await page.locator('.sources-connection').waitFor()
    const list=(await api('GET','/api/v1/sources')).body.sources;assert.equal(list.length,1);sourceId=list[0].id
    assert.equal(list[0].name,'微信');assert.equal(list[0].monitoring.mode,'selected')
    assert.equal(list[0].monitoring.targets.find(t=>t.id==='wechat:group:group-test').note,'Focus on project deadlines; ignore casual chat.')
    const imported=sent.filter(r=>r.url.endsWith('/import'));assert.ok(imported.some(r=>r.body.includes(record)));assert.ok(imported.every(r=>!r.body.includes(hidden)))
    assert.equal(await page.getByRole('dialog').count(),0)
    assert.equal((await api('GET','/api/v1/sources/'+sourceId+'/events')).body.events.length,1)
    await page.screenshot({path:new URL('./screenshots/sources-desktop.png',import.meta.url).pathname})
  })
  await check('right monitoring configuration persists notes and disables reception; no unsolicited sources',async()=>{
    await page.reload();await page.locator('.sources-details').waitFor()
    const target=page.locator('.sources-target').filter({hasText:'Project group'})
    assert.equal(await target.locator('textarea').inputValue(),'Focus on project deadlines; ignore casual chat.')
    await target.locator('input[type=checkbox]').uncheck();await target.locator('textarea').fill('Updated project context')
    await page.getByRole('button',{name:'保存监控对象与备注',exact:true}).click()
    await page.waitForFunction(()=>!document.querySelector('.sources-target input[type=checkbox]:checked'))
    const saved=(await api('GET','/api/v1/sources')).body.sources[0];assert.equal(saved.monitoring.targets.find(t=>t.id==='wechat:group:group-test').enabled,false)
    const filtered=await api('POST','/api/v1/sources/'+sourceId+'/import',{format:'chatlab',data:{...group,messages:[{...group.messages[0],platformMessageId:'group-2'}]}})
    assert.equal(filtered.body.accepted,0);assert.equal(filtered.body.filtered,1)
    assert.equal(await page.locator('.sources-connection').count(),1);assert.equal(await page.locator('.sources-service-picker').count(),0)
  })
  await check('catalog is discovery only; user explicitly selects new group and adds note',async()=>{
    ingestToken=(await api('POST','/api/v1/sources/'+sourceId+'/token',{})).body.token
    await api('POST','/api/v1/ingest/catalog',{subjects:[{id:'wechat:group:other',kind:'group',label:'Discovered team'}]},ingestToken)
    await page.getByRole('button',{name:'刷新工具的会话目录',exact:true}).click()
    await page.locator('.sources-catalog').getByRole('button',{name:/Discovered team/}).waitFor()
    const before=(await api('GET','/api/v1/sources')).body.sources[0];assert.ok(!before.monitoring.targets.some(t=>t.id==='wechat:group:other'))
    await page.locator('.sources-catalog').getByRole('button',{name:/Discovered team/}).click()
    const newTarget=page.locator('.sources-target').filter({hasText:'Discovered team'});await newTarget.waitFor();await newTarget.locator('textarea').fill('Only release announcements')
    await page.getByRole('button',{name:'保存监控对象与备注',exact:true}).click()
    await page.reload();await page.locator('.sources-target').filter({hasText:'Discovered team'}).waitFor()
    const after=(await api('GET','/api/v1/sources')).body.sources[0];assert.equal(after.monitoring.targets.find(t=>t.id==='wechat:group:other').note,'Only release announcements')
  })
  await check('right reception shows only selected body, mobile remains usable, delete cleans source',async()=>{
    await page.getByRole('button',{name:'接收记录',exact:true}).click();await page.locator('.sources-events').getByText(record,{exact:true}).waitFor()
    assert.equal(await page.getByText(hidden,{exact:true}).count(),0)
    await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    await page.getByRole('button',{name:'监控对象',exact:true}).click();await page.screenshot({path:new URL('./screenshots/sources-mobile.png',import.meta.url).pathname})
    await page.getByRole('button',{name:'来源设置',exact:true}).click();await page.getByRole('button',{name:'删除来源和记录',exact:true}).click()
    await page.getByRole('dialog').getByRole('button',{name:'删除来源和记录',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('.sources-connection'))
    assert.equal((await api('GET','/api/v1/sources/'+sourceId+'/events')).status,404);assert.equal(errors.length,0)
  })
  globalThis.qaReport={checks,errors,limitations:['synthetic exported text only; no WeFlow process or third-party account access','headless Chrome on macOS; other operating systems unverified']}
} catch(e){console.error(e.stack);process.exitCode=1}
finally {await browser?.close();server?.closeAllConnections();if(server)await new Promise(r=>server.close(r));await core?.stop();await pg?.stop();rmSync(root,{recursive:true,force:true});const report={...(globalThis.qaReport??{checks}),totalMs:Date.now()-started};writeFileSync(new URL('./sources-browser-results.json',import.meta.url),JSON.stringify(report,null,2));console.table(checks);console.log('TOTAL',report.totalMs,'ms')}
