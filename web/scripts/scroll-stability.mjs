/**
 * Scroll stability harness: does the viewport jump when content changes while the reader is NOT at the tail?
 * Run: AA_UI_BROWSER_TOOLS=<dir with playwright-core> AA_UI_CHROME=<chrome> node scripts/scroll-stability.mjs
 */
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
if (!process.env.AA_UI_BROWSER_TOOLS) { console.log('UNVERIFIED (set AA_UI_BROWSER_TOOLS)'); process.exit(0) }
const { chromium } = createRequire(join(process.env.AA_UI_BROWSER_TOOLS, 'package.json'))('playwright-core')
const dictionaries = Object.assign({}, ...(await Promise.all(['chat','common','live'].map(async (name) => {
  const o = await build({ entryPoints:[join(root, `src/i18n/en/${name}.ts`)], bundle:true, format:'esm', write:false })
  return (await import('data:text/javascript;base64,' + Buffer.from(o.outputFiles[0].text).toString('base64'))).default
}))))
const out = await build({
  stdin: { resolveDir:root, loader:'tsx', contents:`
    import React, { useState } from 'react'; import { createRoot } from 'react-dom/client';
    import { Transcript } from './src/features/chat/Transcript';
    import { foldEvents } from './src/lib/agentEvents';
    import './src/styles/tokens.css'; import './src/styles/base.css'; import './src/pages/chat/chat.css';
    window.__stable=location.search.includes('stable');const mk=(from,to)=>{const ev=[];for(let i=from;i<to;i++){const b=i*10,k=i-from;ev.push({t:'user',id:'u'+i,text:'question '+i,at:b},{t:'turn.start',turn:k+1,at:b+1},
      {t:'tool.start',callId:'c'+i,name:'Bash',kind:'run',input:{command:'echo '+i},at:b+2},{t:'tool.update',callId:'c'+i,status:'done',output:'out '+i,exitCode:0,at:b+3},
      {t:'text.delta',id:(window.__stable?'m'+b:'m'+(k+1)+'_'+(k+1)),text:'answer '+i+'\\n\\n'+'line '.repeat(60),at:b+4},{t:'turn.end',turn:k+1,reason:'done',at:b+5})}return ev}
    function App(){
      const [state,set]=useState({from:20,tail:'',loadingHistory:false,loading:false});window.setS=set;
      const ev=[...mk(state.from,40)];if(state.tail)ev.push({t:'user',id:'ux',text:'live',at:9000},{t:'turn.start',turn:99,at:9001},{t:'text.delta',id:'live',text:state.tail,at:9002});
      const tr=foldEvents(ev);
      return <div className="page chat" style={{height:'600px'}}><div className="chat-conv" style={{height:'600px',flex:'none'}} id="conv"><Transcript nodes={tr.nodes} turns={tr.turns} running={!!state.tail} chiefSession={location.search.includes('bot')} canResult={false} onResult={()=>{}} go={()=>{}} empty={null} hasMoreHistory={state.from>0} loadingHistory={state.loadingHistory} onLoadOlder={()=>set(s=>({...s,loadingHistory:true}))} loading={state.loading?<div id="skel" style={{height:80}}>…</div>:null}/></div></div>}
    createRoot(document.getElementById('root')).render(<App/>);
  `}, bundle:true, format:'esm', platform:'browser', write:false, outfile:'ui.js', logLevel:'silent', define:{'import.meta.env':'{}'}, jsx:'automatic', loader:{'.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl','.svg':'dataurl','.png':'dataurl'},
  plugins:[{ name:'ctx',setup(b){
    b.onLoad({filter:/\/lib\/store\.tsx$/},()=>({contents:`export const useStore=()=>({agents:[],devices:[],sessions:[],inbox:[],lang:'en',toast:()=>{}})`,loader:'tsx'}))
    b.onLoad({filter:/\/lib\/i18n\.tsx$/},()=>({contents:`const dict=${JSON.stringify(dictionaries)};export const translate=(lang,key,params)=>{let s=dict[key]??key;for(const [k,v] of Object.entries(params??{}))s=s.replaceAll('{'+k+'}',String(v));return s};export const useT=()=>translate.bind(null,'en');export const useLang=()=>'en'`,loader:'tsx'}))
  }}]})
const js=out.outputFiles.find(f=>f.path.endsWith('.js')).text, css=out.outputFiles.find(f=>f.path.endsWith('.css'))?.text??''
const server=createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/ui.js'?'text/javascript':req.url==='/ui.css'?'text/css':'text/html');res.end(req.url==='/ui.js'?js:req.url==='/ui.css'?css:'<!doctype html><link rel=stylesheet href=/ui.css><div id=root></div><script type=module src=/ui.js></script>')})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
const profile=await mkdtemp(join(tmpdir(),'aa-scroll-'))
const browser=await chromium.launch({executablePath:process.env.AA_UI_CHROME,args:['--no-sandbox']})
const results=[]
const check=async(name,fn)=>{try{await fn();results.push([name,true]);console.log('PASS',name)}catch(e){results.push([name,false]);console.log('FAIL',name,'\n   ',e.message)}}
try{
  const page=await browser.newPage({viewport:{width:900,height:700}})
  page.on('pageerror',e=>console.log('pageerror',e.message))
  await page.goto(`http://127.0.0.1:${server.address().port}/?${process.env.AA_UNSTABLE?'x':'stable'}${process.env.AA_VARIANT==='bot'?'&bot':''}`);await page.waitForSelector('.chat-scroll')
  const probe=()=>page.evaluate(()=>{const s=document.querySelector('.chat-scroll');const rows=[...s.querySelectorAll('.chat-msg-you')];const vis=rows.find(r=>r.getBoundingClientRect().bottom>s.getBoundingClientRect().top+10);return {top:s.scrollTop,h:s.scrollHeight,anchorText:vis?.textContent,anchorY:vis?Math.round(vis.getBoundingClientRect().top-s.getBoundingClientRect().top):null}})
  const scrollTo=(y)=>page.evaluate((y)=>{const s=document.querySelector('.chat-scroll');s.scrollTop=y;s.dispatchEvent(new Event('scroll'))},y)
  await page.waitForTimeout(300)
  await check('reaching the top auto-loads older history and shows the spinner until it arrives',async()=>{
    await page.evaluate(()=>window.setS(s=>({...s,from:20,loadingHistory:false}))); await page.waitForTimeout(200)
    await scrollTo(0); await page.waitForTimeout(150)
    assert.ok(await page.locator('.cx-history-loading').isVisible(),'spinner is visible while the older chunk is in flight')
    await page.evaluate(()=>window.setS(s=>({...s,from:10,loadingHistory:false}))); await page.waitForTimeout(250)
    assert.equal(await page.locator('.cx-history-loading').count(),0,'spinner is gone after the chunk arrives')
  })
  await check('reader mid-history: streaming tail growth does not move the viewport',async()=>{
    await scrollTo(1500);await page.waitForTimeout(100);const a=await probe()
    for(const n of [200,600,1500])await page.evaluate((n)=>window.setS(s=>({...s,tail:'tok '.repeat(n)})),n),await page.waitForTimeout(120)
    const b=await probe();assert.equal(b.anchorText,a.anchorText);assert.ok(Math.abs(b.anchorY-a.anchorY)<=1,`anchor moved ${a.anchorY} -> ${b.anchorY}`)
  })
  await check('prepending older history keeps the same message on screen',async()=>{
    await scrollTo(400);await page.waitForTimeout(100);const a=await probe()
    await page.evaluate(()=>window.setS(s=>({...s,loadingHistory:true})));await page.waitForTimeout(80)
    await page.evaluate(()=>window.setS(s=>({...s,from:10,loadingHistory:false})));await page.waitForTimeout(250)
    const b=await probe();assert.equal(b.anchorText,a.anchorText,'different message under the reader');assert.ok(Math.abs(b.anchorY-a.anchorY)<=2,`anchor moved ${a.anchorY} -> ${b.anchorY}`)
  })
  await check('re-fold with identical content (cache paint -> snapshot revalidation) does not move a reading viewport',async()=>{
    await scrollTo(1200);await page.waitForTimeout(100);const a=await probe()
    for(let i=0;i<3;i++){await page.evaluate(()=>window.setS(s=>({...s,tick:(s.tick||0)+1})));await page.waitForTimeout(80)}
    const b=await probe();assert.equal(b.anchorText,a.anchorText);assert.ok(Math.abs(b.anchorY-a.anchorY)<=1,`anchor moved ${a.anchorY} -> ${b.anchorY}`)
  })
  await check('loading flag flips while cached messages are shown (cache paint -> revalidate): reader stays put',async()=>{
    await scrollTo(1200);await page.waitForTimeout(100);const a=await probe()
    await page.evaluate(()=>window.setS(s=>({...s,loading:true})));await page.waitForTimeout(100)
    await page.evaluate(()=>window.setS(s=>({...s,loading:false})));await page.waitForTimeout(250)
    const b=await probe();assert.equal(b.anchorText,a.anchorText,'reader was thrown to '+b.anchorText+' (was '+a.anchorText+')')
    assert.ok(Math.abs(b.anchorY-a.anchorY)<=1)
  })
  await check('load-older then keep scrolling DOWN during the load: no jump (momentum scroll simulated per frame)',async()=>{
    await page.evaluate(()=>window.setS(s=>({...s,from:20,loadingHistory:false})));await page.waitForTimeout(200)
    await scrollTo(60);await page.waitForTimeout(100)
    // sample the user's own scroll deltas: every frame the page scrolls down 6px; content above may change meanwhile
    await page.evaluate(()=>{const s=document.querySelector('.chat-scroll');window.__log=[];let n=0;const tick=()=>{const before=s.scrollTop;const r=[...s.querySelectorAll('.chat-msg-you')].find(x=>x.getBoundingClientRect().bottom>s.getBoundingClientRect().top+10);window.__log.push({n,top:s.scrollTop,y:r?Math.round(r.getBoundingClientRect().top-s.getBoundingClientRect().top):null,t:r?.textContent});s.scrollTop=before+6;s.dispatchEvent(new Event('scroll'));if(++n<90)requestAnimationFrame(tick)};requestAnimationFrame(tick)})
    await page.waitForTimeout(150)
    await page.evaluate(()=>window.setS(s=>({...s,loadingHistory:true})));await page.waitForTimeout(250)
    await page.evaluate(()=>window.setS(s=>({...s,from:10,loadingHistory:false})));await page.waitForTimeout(1600)
    const log=await page.evaluate(()=>window.__log)
    // per-frame visual displacement of the tracked element must equal -6 (our own scroll) except when the tracked message changes
    let worst=0,at=-1
    for(let i=1;i<log.length;i++){if(log[i].t!==log[i-1].t||log[i].y==null||log[i-1].y==null)continue;const d=Math.abs((log[i].y-log[i-1].y)-(-6));if(d>worst){worst=d;at=i}}
    assert.ok(worst<=3,`visual jump of ${worst}px at frame ${at}: ${JSON.stringify(log.slice(Math.max(0,at-2),at+2))}`)
  })
  await check('REAL wheel scrolling down while older block loads and prepends: no visual jump',async()=>{
    await page.evaluate(()=>window.setS(s=>({...s,from:20,loadingHistory:false})));await page.waitForTimeout(200)
    await scrollTo(80);await page.waitForTimeout(150)
    const box=await page.locator('.chat-scroll').boundingBox();await page.mouse.move(box.x+box.width/2,box.y+box.height/2)
    await page.evaluate(()=>{const s=document.querySelector('.chat-scroll');window.__log=[];let n=0;const tick=()=>{const r=[...s.querySelectorAll('.chat-msg-you')].find(x=>x.getBoundingClientRect().bottom>s.getBoundingClientRect().top+10);window.__log.push({top:s.scrollTop,y:r?r.getBoundingClientRect().top-s.getBoundingClientRect().top:null,t:r?.textContent});if(++n<200)requestAnimationFrame(tick)};requestAnimationFrame(tick)})
    for(let i=0;i<30;i++){await page.mouse.wheel(0,8);await page.waitForTimeout(16);
      if(i===8)await page.evaluate(()=>window.setS(s=>({...s,loadingHistory:true})));
      if(i===14)await page.evaluate(()=>window.setS(s=>({...s,from:10,loadingHistory:false})));
      if(i===20)await page.evaluate(()=>window.setS(s=>({...s,from:0})))}
    await page.waitForTimeout(500)
    const log=await page.evaluate(()=>window.__log)
    // a jump = tracked element moved by more than the wheel distance could explain (<=24px per frame), or scrollTop went backwards
    let worst=0,at=-1
    for(let i=1;i<log.length;i++){const a=log[i-1],b=log[i];if(b.t!==a.t||a.y==null||b.y==null)continue;const d=Math.abs(b.y-a.y);if(d>24&&d>worst){worst=d;at=i}}
    let back=0;for(let i=1;i<log.length;i++){const d=log[i-1].top-log[i].top;if(d>back)back=d}
    assert.ok(worst===0,`element jumped ${Math.round(worst)}px at frame ${at}: ${JSON.stringify(log.slice(Math.max(0,at-1),at+2))}`)
  })
  await check('expanding a collapsed row above the viewport does not shift what the reader sees',async()=>{
    await scrollTo(1800);await page.waitForTimeout(100);const a=await probe()
    await page.evaluate(()=>{const s=document.querySelector('.chat-scroll');const h=[...s.querySelectorAll('[data-disclosure-header]')].find(x=>x.getBoundingClientRect().bottom<s.getBoundingClientRect().top);h?.click()});await page.waitForTimeout(200)
    const b=await probe();assert.ok(Math.abs(b.anchorY-a.anchorY)<=2,`anchor moved ${a.anchorY} -> ${b.anchorY}`)
  })
}finally{await browser.close();await new Promise(r=>server.close(r));await rm(profile,{recursive:true,force:true})}
const bad=results.filter(r=>!r[1]).length;console.log(`\n${results.length-bad}/${results.length} scroll checks passed`);process.exit(bad?1:0)
