// User runtime: real installed Codex, explicit app-owned HOME/config and existing gateway.
// Never copies the user's ~/.codex or ~/.claude; no fake CLI, test hook or transcript scanning.
//
// NOTE: this helper pairs a NEW device on the hub and keeps the paired token under <AA_LIVE_ROOT>/state, so every run
// leaves one device row behind (name from AA_DEVICE_NAME, default "AnywhereAI live test device"). That row stays in the
// device list forever and its agents show up as "offline" in the app. After a run, revoke it in Settings > Devices (or
// with the admin token) or reuse the same AA_LIVE_ROOT so the stored token pairs the same device again.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {DeviceNode,buildDeviceTools,createCodexAdapter,fileTokenStore,resolveLocations} from '../node/dist/index.js'
const root=process.env.AA_LIVE_ROOT
if(!root)throw new Error('AA_LIVE_ROOT is required')
for(const d of ['home','codex','claude','dsh','state','vault','workspace','shell'])mkdirSync(join(root,d),{recursive:true,mode:0o700})
const gateway=JSON.parse(readFileSync(join(homedir(),'.config','cc-codex','server.json'),'utf8'))
const env={HOME:join(root,'home'),CODEX_HOME:join(root,'codex'),CLAUDE_CONFIG_DIR:join(root,'claude'),DSH_HOME:join(root,'dsh'),OPENAI_API_KEY:gateway.gateway.api_key}
const model=gateway.models.codex.default,base='http://127.0.0.1:'+gateway.ports.codex_adapter+'/v1'
const adapter=createCodexAdapter({command:process.env.AA_CODEX_BIN??'codex',env,args:['-c','model='+JSON.stringify(model),'-c','model_provider="anywhereai"','-c','model_providers.anywhereai.name="AnywhereAI"','-c','model_providers.anywhereai.base_url='+JSON.stringify(base),'-c','model_providers.anywhereai.env_key="OPENAI_API_KEY"','-c','model_providers.anywhereai.wire_api="responses"']})
const hubUrl='ws://127.0.0.1:18788/api/v1/link'
const store=fileTokenStore(join(root,'state','device-token.json'))
const locations=resolveLocations({homeDir:env.HOME,userDataDir:join(root,'shell'),args:{home:join(root,'state'),vault:join(root,'vault'),workspace:join(root,'workspace'),shellData:join(root,'shell')}})
const node=new DeviceNode({hubUrl,homeDir:env.HOME,stateDir:join(root,'state'),store,locations,tools:buildDeviceTools({locations,homeDir:env.HOME,env:process.env,exec:process.env.AA_DEVICE_EXEC==='1'}),device:{name:process.env.AA_DEVICE_NAME??'AnywhereAI live test device',platform:'macos',os:{name:'macOS'},app:{name:'AnywhereAI',version:'0.1.0'}},agents:[{id:'codex',name:'Codex · 真实网关',adapter}],log:(level,msg)=>{if(level==='error')console.error(JSON.stringify({level,msg}))}})
if(!store.load()){
 const cfg=JSON.parse(readFileSync(process.env.AA_LIVE_CREDENTIALS_FILE,'utf8'))
 const r=await fetch('http://127.0.0.1:18788/api/v1/pairing',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+cfg.adminToken},body:JSON.stringify({role:'device',scope:'write',label:'User local Codex runtime'})})
 if(!r.ok)throw new Error('Pairing failed '+r.status)
 await node.link.pair((await r.json()).pairingCode)
}
await node.start()
writeFileSync(join(root,'runtime-status.json'),JSON.stringify({pid:process.pid,deviceId:store.load().deviceId,workspace:join(root,'workspace'),model,hub:'http://127.0.0.1:18788'})+'\n',{mode:0o600})
console.log('AnywhereAI real Codex node started; no fake Agent.')
let stopping=false
const stop=async()=>{if(stopping)return;stopping=true;await node.stop();await adapter.dispose?.();process.exitCode=0}
process.on('SIGTERM',()=>void stop());process.on('SIGINT',()=>void stop())
