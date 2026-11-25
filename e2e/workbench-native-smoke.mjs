/** Real production Web + Electron guest + core + embedded PG + DeviceNode + PTY. Only unused Agent adapter is scripted.
 * PATH=<NODE24_BIN>:$PATH AA_BROWSER_TOOLS_MANIFEST=<playwright-core/package.json> node --experimental-strip-types e2e/workbench-native-smoke.mjs
 * Build platform + web before running. Everything uses os.tmpdir(); no model calls or SSH forwarding.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer, request } from 'node:http'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join, extname } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { bootCore } from '../server/core/src/boot.ts'
import { Db } from '../server/core/src/db/pool.ts'
import { startEmbedded } from '../server/core/src/db/embedded.ts'
import { loadConfig } from '../server/core/src/config.ts'
import { createRootLogger } from '../server/core/src/util/logger.ts'
import { DeviceNode } from '../node/src/node.ts'
import { fileTokenStore } from '../node/src/link/token-store.ts'
import { resolveLocations } from '../node/src/locations/resolve.ts'
import { createOarAdapter } from '../node/src/adapters/oar.ts'
import { buildDeviceTools } from '../node/src/tools.ts'
const platform = new URL('../', import.meta.url).pathname
const { _electron } = createRequire(process.env.AA_BROWSER_TOOLS_MANIFEST ?? '/nonexistent/package.json')('playwright-core')
const executablePath = createRequire(join(platform, 'desktop/package.json'))('electron')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-workbench-native-'))), results = [], started = Date.now()
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const check = async (name, fn) => { try { await fn(); results.push({ name, status: 'PASS' }); console.log('PASS', name) } catch (e) { results.push({ name, status: 'FAIL', error: e.message }); throw e } }
const wait = async (fn, label, ms = 15000) => { const end=Date.now()+ms; while(!(await fn())){ if(Date.now()>end)throw Error('timeout '+label); await new Promise(r=>setTimeout(r,60)) } }
let pg, core, device, server, app, ptyPid, pgPid
try {
 pg = await startEmbedded({dir:join(root,'pg')})
 const token='test-'+randomBytes(24).toString('hex'), log=createRootLogger({level:'silent'})
 core=await bootCore(loadConfig({AA_ADMIN_TOKEN:token,AA_DATA_DIR:join(root,'data'),AA_PORT:'0'}),log,new Db(pg.url,log),{tokenizer:false})
 const coreBase='http://127.0.0.1:'+core.app.server.address().port
 const home=join(root,'device-home'),cwd=join(home,'workspace');mkdirSync(cwd,{recursive:true});writeFileSync(join(cwd,'demo.txt'),'REAL_DEVICE_WORKSPACE\n')
 const locations=resolveLocations({homeDir:home,userDataDir:join(root,'device-shell'),args:{home:join(root,'aa-home'),vault:join(root,'vault'),workspace:cwd}})
 const store=fileTokenStore(join(root,'node','token.json'))
 device=new DeviceNode({hubUrl:coreBase.replace('http','ws')+'/api/v1/link',stateDir:join(root,'node'),locations,homeDir:home,store,tools:buildDeviceTools({locations,homeDir:home}),agents:[{id:'testing',name:'Test CLI',adapter:createOarAdapter({runtimeId:'scripted'})}],device:{name:'Workbench test device',platform:'macos',os:{name:'macos'},app:{name:'test',version:'0'}}})
 const req=async(method,path,body)=>{const r=await fetch(coreBase+'/api/v1'+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});const b=await r.json();if(!r.ok)throw Error(b.error?.code??'HTTP_'+r.status);return b}
 const pair=await req('POST','/pairing',{role:'device',scope:'write'});await device.link.pair(pair.pairingCode);await device.start();await wait(()=>device.link.state()==='online','online')
 const opened=await req('POST','/sessions',{deviceId:store.load().deviceId,agentId:'testing',cwd,writes:true});const sid=opened.session.id
 server=createServer((r,s)=>{const path=new URL(r.url,'http://localhost').pathname;if(path.startsWith('/api/')){const up=request(coreBase+r.url,{method:r.method,headers:r.headers},v=>{s.writeHead(v.statusCode,v.headers);v.pipe(s)});r.pipe(up);up.on('error',()=>s.destroy());s.on('close',()=>up.destroy());return}if(path==='/browser-fixture'){s.setHeader('content-type','text/html');s.end('<title>REAL_WORKBENCH_WEBPAGE</title><h1>Real browser page</h1>');return}try{const file=join(platform,'web/dist',path==='/'?'index.html':path);s.setHeader('content-type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.woff2':'font/woff2'})[extname(file)]??'application/octet-stream');s.end(readFileSync(file))}catch{s.writeHead(404);s.end()}})
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port
 const testShell=join(root,'test-shell');mkdirSync(testShell)
 writeFileSync(join(testShell,'package.json'),JSON.stringify({name:'aa-workbench-test',main:'main.cjs'}))
 writeFileSync(join(testShell,'main.cjs'),`const{app,BrowserWindow,ipcMain}=require('electron');app.setPath('userData',${JSON.stringify(join(root,'app-shell'))});app.whenReady().then(()=>{const win=new BrowserWindow({width:1360,height:900,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,preload:${JSON.stringify(join(root,'test-shell','preload.cjs'))}}});const isAppUrl=url=>new URL(url).origin===${JSON.stringify(origin)};const trusted=e=>{if(e.sender!==win.webContents||e.senderFrame!==win.webContents.mainFrame||!isAppUrl(e.senderFrame.url))throw Error('forbidden')};require(${JSON.stringify(join(platform,'desktop/src/browser-host.cjs'))}).registerBrowserIpc({ipcMain,trusted,getWindow:()=>win,isAppUrl});win.loadURL(${JSON.stringify(origin+'/#/chat/'+sid)});win.on('closed',()=>app.quit())});app.on('window-all-closed',()=>app.quit())`)
 writeFileSync(join(testShell,'preload.cjs'),`const{contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('aaBrowser',Object.fromEntries([...['open','navigate','action','layout','state','close'].map(m=>[m,input=>ipcRenderer.invoke('aa:browser:'+m,input)]),['onEvent',cb=>{const h=(_e,v)=>cb(v);ipcRenderer.on('aa:browser:event',h);return()=>ipcRenderer.removeListener('aa:browser:event',h)}]]));`)
 app=await _electron.launch({executablePath,args:[testShell],env:{...process.env,AA_DEV_URL:origin+'/#/chat/'+sid,HOME:join(root,'app-home'),AA_HOME:join(root,'app-data'),AA_VAULT:join(root,'app-vault'),AA_WORKSPACE:join(root,'app-workspace'),AA_SHELL_DATA:join(root,'app-shell'),DSH_HOME:join(root,'dsh'),CODEX_HOME:join(root,'codex'),CLAUDE_CONFIG_DIR:join(root,'claude')}})
 const page=await app.firstWindow(), errors=[];page.on('pageerror',e=>errors.push(e.message));await page.waitForSelector('.onb')
 await page.evaluate(token=>{localStorage.setItem('aa.settings.v1',JSON.stringify({onboardingDone:true}));localStorage.setItem('aa.hub',JSON.stringify({url:'',token}))},token);await page.reload();await page.locator('.strip-panel-toggle button').waitFor();await page.locator('.strip-panel-toggle button').click()
 await check('DSH Start opens workspace files from the real session device',async()=>{await page.locator('[data-testid=workbench-start]:visible').getByRole('button',{name:/工作区文件|Workspace files/}).click();await page.locator('.cx-browser-row',{hasText:'demo.txt'}).waitFor();await page.locator('.cx-browser-row',{hasText:'demo.txt'}).click();await page.getByText('REAL_DEVICE_WORKSPACE',{exact:false}).waitFor();assert.equal(await page.locator('.wb-tabbar [role=tab]',{hasText:'demo.txt'}).count(),1)})
 const start=async()=>{const button=page.getByRole('button',{name:/打开开始页|Open Start tab/,exact:true});if(await button.count())await button.click();else await page.locator('.wb-tabbar [role=tab]',{hasText:/开始|Start/}).click();await page.locator('[data-testid=workbench-start]:visible').waitFor()}
 let termId
 await check('Actual xterm keyboard input reaches device PTY and prints its cwd',async()=>{await start();await page.locator('[data-testid=workbench-start]:visible').getByRole('button',{name:/新建终端|New terminal/}).click();const term=page.locator('[data-testid=terminal-tab]:visible');await page.waitForFunction(()=>!!document.querySelector('[data-testid=terminal-tab]')?.dataset.terminalId);termId=await term.getAttribute('data-terminal-id');const record=device.terminals.read({terminalId:termId,sessionId:sid,ownerId:'admin',after:0});const info=device.terminals.open({terminalId:termId,sessionId:sid,ownerId:'admin',cwd,cols:80,rows:24});ptyPid=info.pid;assert.ok(alive(ptyPid));const input=term.locator('.xterm-helper-textarea');await input.focus();await page.keyboard.type("printf 'REAL_UI_PTY\\n'; pwd; stty size",{delay:4});await page.keyboard.press('Enter');let cursor=0,output='';await wait(()=>{const data=device.terminals.read({terminalId:termId,sessionId:sid,ownerId:'admin',after:cursor});for(const chunk of data.chunks){assert.equal(chunk.seq,cursor+1);cursor=chunk.seq;output+=chunk.data}return output.includes('REAL_UI_PTY\r\n'+cwd)},'PTY command output').catch(error=>{console.log('PTY diagnostic',JSON.stringify(output));throw error});assert.ok(record.status==='running')})
 await check('Switch tab and hide panel preserve PTY; reopening restores same terminal',async()=>{await start();await page.locator('.strip-panel-toggle button').click();assert.ok(alive(ptyPid));await page.locator('.strip-panel-toggle button').click();await page.locator('.wb-tabbar [role=tab]',{hasText:/终端|Terminal/}).click();assert.equal(await page.locator('[data-testid=terminal-tab]:visible').getAttribute('data-terminal-id'),termId);assert.ok(alive(ptyPid))})
 await check('Browser tab uses actual isolated Electron guest and leaves existing terminal alive',async()=>{await start();await page.locator('[data-testid=workbench-start]:visible').getByRole('button',{name:/浏览器|Browser/}).click();await page.locator('.aa-browser-address').fill(origin.replace('127.0.0.1','localhost')+'/browser-fixture');await page.locator('.aa-browser-address').press('Enter');await wait(async()=>{const states=await app.evaluate(({webContents})=>webContents.getAllWebContents().filter(w=>w.getTitle()==='REAL_WORKBENCH_WEBPAGE').map(w=>w.getURL()));return states.length===1},'native browser page');const isolation=await app.evaluate(async({webContents})=>{const guest=webContents.getAllWebContents().find(w=>w.getTitle()==='REAL_WORKBENCH_WEBPAGE');return guest.executeJavaScript('({node:typeof require,secrets:typeof window.aaSecrets})')});assert.deepEqual(isolation,{node:'undefined',secrets:'undefined'});assert.ok(alive(ptyPid))})
 await check('Closing terminal tab kills PTY; closing browser tab destroys guest',async()=>{await page.getByRole('button',{name:/关闭「终端」标签页|Close “Terminal” tab/}).click();await wait(()=>!alive(ptyPid),'PTY closed');await page.getByRole('button',{name:/关闭「REAL_WORKBENCH_WEBPAGE」标签页|Close “REAL_WORKBENCH_WEBPAGE” tab/}).click();assert.equal(await app.evaluate(({webContents})=>webContents.getAllWebContents().filter(w=>w.getTitle()==='REAL_WORKBENCH_WEBPAGE').length),0)})
 await check('No renderer errors; App and device still connected',async()=>{assert.deepEqual(errors,[]);assert.equal(device.link.state(),'online')})
} catch(e){console.error(e.stack);process.exitCode=1}
finally{await app?.close();await device?.stop();server?.closeAllConnections();if(server)await new Promise(r=>server.close(r));await core?.stop();await pg?.stop();if(ptyPid&&alive(ptyPid)){console.error('FAIL PTY process remains');process.exitCode=1}rmSync(root,{recursive:true,force:true});console.table(results);console.log(`${results.filter(r=>r.status==='PASS').length}/${results.length} PASS · runtime ${Date.now()-started}ms`)}
