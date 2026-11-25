/** Real Electron WebContentsView + production BrowserTab + local HTTP server. No model, external URLs, user profile,
 * or hub tokens. Run with Node 24:
 * AA_BROWSER_TOOLS_MANIFEST=<playwright-core/package.json> node scripts/browser-workspace-smoke.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { _electron: electron } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST ?? '/nonexistent/package.json')('playwright-core')
const { build } = createRequire(new URL('../../web/package.json', import.meta.url))('esbuild')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-browser-workspace-')))
const started = Date.now(), results = []
const check = async (name, fn) => {
  try { await fn(); results.push({ name, status: 'PASS' }); console.log('PASS', name) }
  catch (error) { results.push({ name, status: 'FAIL', error: error.message }); throw error }
}
const labels = { 'browser.address': 'Web address', 'browser.go': 'Open page', 'browser.back': 'Back', 'browser.forward': 'Forward', 'browser.reload': 'Reload page', 'browser.stop': 'Stop loading' }
const module = await build({
  stdin: { contents: `import React,{StrictMode,useState} from 'react';import {createRoot} from 'react-dom/client';import{BrowserTab}from './src/features/inspector/BrowserTab';
  function App(){const [active,setActive]=useState(true),[open,setOpen]=useState(true);window.setBrowserActive=setActive;window.setBrowserOpen=setOpen;return <div style={{height:600,width:550,marginLeft:300,marginTop:60}}>{open&&<BrowserTab id="browser_test" active={active} onOpenRequested={url=>window.openRequested=url}/>}</div>}
  createRoot(document.getElementById('root')).render(<StrictMode><App/></StrictMode>);`, resolveDir: new URL('../../web', import.meta.url).pathname, loader: 'tsx' },
  bundle: true, platform: 'browser', format: 'iife', write: false, outfile: 'browser.js',
  plugins: [{ name: 'isolated-test-context', setup(b) {
    b.onResolve({ filter: /lib\/(i18n|active)$/ }, args => ({ path: args.path.includes('i18n') ? 'i18n' : 'active', namespace: 'browser-test' }))
    b.onLoad({ filter: /.*/, namespace: 'browser-test' }, args => ({ contents: args.path === 'i18n' ? `export const useT=()=>k=>(${JSON.stringify(labels)})[k]??k` : 'export const useActivePage=()=>true', loader: 'js' }))
  } }],
})
const js = module.outputFiles.find(file => file.path.endsWith('.js')).text
const css = module.outputFiles.find(file => file.path.endsWith('.css'))?.text ?? ''
let loads = 0, blockedAppHits = 0
const server = createServer((req, res) => {
  if (req.url === '/browser.js') { res.setHeader('content-type', 'text/javascript'); res.end(js); return }
  if (req.url === '/browser.css') { res.setHeader('content-type', 'text/css'); res.end(css); return }
  if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<html><body style="margin:0"><div id="root"></div><link rel="stylesheet" href="/browser.css"><script src="/browser.js"></script></body></html>'); return }
  if (req.url === '/privileged') { blockedAppHits++; res.end('should not be reachable by guest'); return }
  loads++
  const second = req.url.startsWith('/two')
  res.setHeader('content-type', 'text/html')
  res.end(`<title>${second ? 'Second page' : 'First page'}</title><h1>${second ? 'TWO' : 'ONE'}</h1><a id="next" href="/two">Next</a><button id="popup" onclick="window.open('/two','_blank')">Popup</button><button id="bad" onclick="location.href='file:///etc/passwd'">Bad</button>`)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port, base = `http://127.0.0.1:${port}`
const hostFile = new URL('../src/browser-host.cjs', import.meta.url).pathname
writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'aa-browser-isolated-test', main: 'main.cjs' }))
writeFileSync(join(root, 'main.cjs'), `const {app,BrowserWindow,ipcMain}=require('electron');let win;app.setPath('userData',${JSON.stringify(join(root, 'profile'))});app.whenReady().then(()=>{win=new BrowserWindow({width:1000,height:800,show:false,webPreferences:{preload:${JSON.stringify(join(root,'preload.cjs'))},contextIsolation:true,nodeIntegration:false,sandbox:true}});const isAppUrl=url=>new URL(url).hostname==='localhost'&&new URL(url).port==='${port}';const trusted=e=>{if(e.sender!==win.webContents||e.senderFrame!==win.webContents.mainFrame||!isAppUrl(e.senderFrame.url))throw Error('forbidden')};require(${JSON.stringify(hostFile)}).registerBrowserIpc({ipcMain,getWindow:()=>win,isAppUrl,trusted});win.loadURL('http://localhost:${port}/');win.on('closed',()=>app.quit());});app.on('window-all-closed',()=>app.quit());`)
writeFileSync(join(root,'preload.cjs'), `const{contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('aaBrowser',Object.fromEntries([...['open','navigate','action','layout','state','close'].map(m=>[m,input=>ipcRenderer.invoke('aa:browser:'+m,input)]),['onEvent',cb=>{const h=(_e,v)=>cb(v);ipcRenderer.on('aa:browser:event',h);return()=>ipcRenderer.removeListener('aa:browser:event',h)}]]));`)
let app
try {
  app = await electron.launch({ executablePath: require('electron'), args: [root], env: { ...process.env, HOME: join(root,'home'), AA_HOME:join(root,'data'), AA_SHELL_DATA:join(root,'profile'), DSH_HOME:join(root,'dsh'), CODEX_HOME:join(root,'codex'), CLAUDE_CONFIG_DIR:join(root,'claude') } })
  const page = await app.firstWindow(), errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.locator('[data-testid=browser-tab]').waitFor()
  await page.waitForFunction(async () => { const result = await window.aaBrowser.state({ id:'browser_test' }); return result.ok })
  let guestId
  const guest = async () => guestId ?? (guestId = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.webContents)?.webContents.id))
  const guestEval = async source => { const id = await guest(); return app.evaluate(({ webContents }, {id,source}) => webContents.fromId(id).executeJavaScript(source), {id,source}) }
  const children = async () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].contentView.children.length)
  await check('Actual BrowserTab opens an HTTP page in a native guest and reports title', async () => {
    await page.getByRole('textbox',{name:'Web address'}).fill(base+'/one')
    await page.getByRole('button',{name:'Open page'}).click()
    await page.waitForFunction(expected => document.querySelector('.aa-browser-address').value===expected,base+'/one')
    await page.waitForFunction(async()=>{const r=await window.aaBrowser.state({id:'browser_test'});return r.ok&&r.value.title==='First page'&&!r.value.loading})
    assert.equal(await children(),1)
    assert.equal(await guestEval('document.querySelector("h1").textContent'),'ONE')
  })
  await check('Webpage has no application bridge, Node, or privileged preload', async()=>{
    const info=await guestEval('({native:typeof window.aaNative,secrets:typeof window.aaSecrets,browser:typeof window.aaBrowser,node:typeof require,process:typeof process})')
    assert.ok(Object.values(info).every(value=>value==='undefined'),JSON.stringify(info))
    const preferences=await app.evaluate(({webContents},id)=>{const p=webContents.fromId(id).getLastWebPreferences();return {preload:p.preload,ci:p.contextIsolation,ni:p.nodeIntegration,sandbox:p.sandbox,webSecurity:p.webSecurity}},await guest())
    assert.equal(preferences.preload,undefined);assert.equal(preferences.ci,true);assert.equal(preferences.ni,false);assert.equal(preferences.sandbox,true);assert.equal(preferences.webSecurity,true)
  })
  await check('Real native history supports links, back, forward, and reload',async()=>{
    await guestEval('document.querySelector("#next").click()')
    await page.waitForFunction(()=>document.querySelector('.aa-browser-address').value.endsWith('/two'))
    await page.getByRole('button',{name:'Back',exact:true}).click()
    await page.waitForFunction(()=>document.querySelector('.aa-browser-address').value.endsWith('/one'))
    await page.getByRole('button',{name:'Forward',exact:true}).click()
    await page.waitForFunction(()=>document.querySelector('.aa-browser-address').value.endsWith('/two'))
    const before=loads;await page.getByRole('button',{name:'Reload page',exact:true}).click()
    await page.waitForFunction(async()=>{const r=await window.aaBrowser.state({id:'browser_test'});return r.ok&&!r.value.loading})
    assert.ok(loads>before)
  })
  await check('Tab hiding and dialogs detach native view without losing the page',async()=>{
    await page.evaluate(()=>window.setBrowserActive(false));await page.waitForFunction(async()=>{const r=await window.aaBrowser.state({id:'browser_test'});return r.ok})
    await new Promise(r=>setTimeout(r,80));assert.equal(await children(),0)
    assert.equal(await guestEval('document.querySelector("h1").textContent'),'TWO')
    await page.evaluate(()=>window.setBrowserActive(true));await new Promise(r=>setTimeout(r,80));assert.equal(await children(),1)
    await page.evaluate(()=>{const d=document.createElement('div');d.id='test-dialog';d.role='dialog';d.textContent='modal';document.body.append(d)})
    await new Promise(r=>setTimeout(r,80));assert.equal(await children(),0)
    await page.evaluate(()=>document.querySelector('#test-dialog').remove());await new Promise(r=>setTimeout(r,80));assert.equal(await children(),1)
  })
  await check('Native browser bounds track real DOM resizing',async()=>{
    await page.evaluate(()=>document.querySelector('#root>div').style.width='420px')
    await new Promise(r=>setTimeout(r,80));const bounds=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].contentView.children[0].getBounds())
    const dom=await page.locator('[data-testid=browser-viewport]').boundingBox();assert.ok(Math.abs(bounds.width-dom.width)<=1);assert.ok(Math.abs(bounds.x-dom.x)<=1);assert.ok(Math.abs(bounds.y-dom.y)<=1)
  })
  await check('Popup requests create no unmanaged window',async()=>{
    await guestEval('document.querySelector("#popup").click()');await page.waitForFunction(()=>window.openRequested?.endsWith('/two'))
    assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().length),1)
  })
  await check('Unsafe URLs, credentials, invalid bounds, and unknown commands are rejected',async()=>{
    for(const url of ['file:///etc/passwd','javascript:alert(1)','data:text/html,unsafe',base.replace('127.0.0.1','localhost')+'/privileged','https://user:pass@example.test/']){
      const result=await page.evaluate(url=>window.aaBrowser.navigate({id:'browser_test',url}),url);assert.equal(result.ok,false);assert.equal(result.error.code,'E_BROWSER_URL')
    }
    const b=await page.evaluate(()=>window.aaBrowser.layout({id:'browser_test',visible:true,bounds:{x:null,y:0,width:500,height:500}}));assert.equal(b.ok,false)
    const a=await page.evaluate(()=>window.aaBrowser.action({id:'browser_test',action:'exec'}));assert.equal(a.ok,false)
    assert.equal(blockedAppHits,0)
  })
  await check('Browser partition refuses privileged app requests and permissions',async()=>{
    const appUrl='http://localhost:'+port+'/privileged'
    assert.equal(await guestEval(`fetch(${JSON.stringify(appUrl)}).then(()=>false,()=>true)`),true)
    const permission=await guestEval('navigator.permissions.query({name:"geolocation"}).then(x=>x.state)');assert.equal(permission,'denied')
    assert.equal(blockedAppHits,0)
  })
  await check('Closing tab destroys guest; no renderer errors or native guests remain',async()=>{
    const id=await guest();await page.evaluate(()=>window.setBrowserOpen(false));await new Promise(r=>setTimeout(r,100));assert.equal(await children(),0)
    assert.equal(await app.evaluate(({webContents},id)=>!!webContents.fromId(id),id),false)
    assert.deepEqual(errors,[])
  })
  await check('Application reload releases every managed guest, including inactive browser tabs',async()=>{
    await page.evaluate(async url=>{await window.aaBrowser.open({id:'reload_test',url});await window.aaBrowser.layout({id:'reload_test',visible:true,bounds:{x:300,y:100,width:400,height:400}})},base+'/one')
    const stale=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].contentView.children[0].webContents.id)
    await page.reload()
    await page.locator('[data-testid=browser-tab]').waitFor()
    await page.waitForFunction(async()=>{const result=await window.aaBrowser.state({id:'reload_test'});return result.ok===false})
    assert.equal(await app.evaluate(({webContents},id)=>!!webContents.fromId(id),stale),false)
  })
} finally {
  await app?.close();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true})
  console.table(results);console.log(`${results.filter(x=>x.status==='PASS').length}/${results.length} PASS · runtime ${Date.now()-started}ms`)
}
