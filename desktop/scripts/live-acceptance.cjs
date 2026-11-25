// Real user-authorized acceptance using existing encrypted state. Never logs secrets/content.
'use strict';
const {app,safeStorage}=require('electron'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {createSetupRuntime}=require('../src/setup.cjs'),{loadNodePackage,nodeDist}=require('../src/dsh-host.cjs');
app.setName('AnywhereAI');app.setPath('userData',process.env.AA_SHELL_DATA);
let setup,manager;const rows=[],started=Date.now();
const check=(name,detail)=>{rows.push({name,status:'PASS',detail});console.log('PASS',name,JSON.stringify(detail))};
app.whenReady().then(async()=>{
 setup=createSetupRuntime({app,safeStorage,webIndex:path.join(__dirname,'../../web/dist/index.html'),getManager:async()=>{
  if(!manager){const mod=await loadNodePackage(nodeDist(process.resourcesPath,false));manager=mod.createDeviceManager({userDataDir:app.getPath('userData'),appVersion:app.getVersion(),platform:process.platform,env:setup.managerEnv,credentialStore:setup.credentials,configuredAgents:setup.configuredAgents,vaultSync:setup.vaultSync});}return manager;
 }});
 await setup.restoreAdapters();await setup.startGateway();const status=await setup.status();
 const request=async(method,route,body)=>{const r=await fetch(status.hub.url+route,{method,headers:{authorization:'Bearer '+status.hub.token,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});const value=await r.json();if(!r.ok)throw new Error(value.error?.code||'E_HTTP_'+r.status);return value;};
 const wait=async(fn,label,ms=90000)=>{const end=Date.now()+ms;while(!await fn()){if(Date.now()>end)throw new Error(label);await new Promise(r=>setTimeout(r,100));}};
 const local=setup.credentials.load().deviceId;
 const agents=(await request('GET','/api/v1/agents')).agents.filter(a=>a.deviceId===local);
 if(!agents.some(a=>a.id==='dsh'&&a.deviceOnline)||!agents.some(a=>a.id==='codex'&&a.deviceOnline))throw new Error('E_LOCAL_AGENT_OFFLINE');
 check('real HTTPS/WSS local DSH and Codex registered',agents.map(a=>({id:a.id,state:a.state,online:a.deviceOnline,kind:a.kind})));
 const docs=(await request('GET','/api/v1/docs/sync')).docs;
 const vault=manager.storage.resolve().vault.path;
 await wait(()=>docs.every(d=>fs.existsSync(path.join(vault,d.path.endsWith('AGENTS.md')?d.path:d.path+'.md'))),'E_BOOTSTRAP_DOCUMENTS');
 check('server document bootstrap to desktop filesystem',docs.length);
 const docPath='inbox/acceptance-'+randomUUID(),file=path.join(vault,docPath+'.md'),body=text=>'---\ntype: note\ncreated: 2026-11-22\n---\n# Acceptance\n\n'+text+'\n';
 fs.mkdirSync(path.dirname(file),{recursive:true});const first=body('local marker'),second=body('server marker');const t0=Date.now();fs.writeFileSync(file,first,{mode:0o600});
 await wait(async()=>{try{return (await request('GET','/api/v1/docs/'+docPath)).doc.body===first}catch{return false}},'E_LOCAL_FILE_SYNC',15000);
 check('desktop Markdown edit reaches real remote core',{elapsedMs:Date.now()-t0});
 const initial=(await request('GET','/api/v1/docs/'+docPath)).doc;const changes=await request('GET','/api/v1/docs/changes?after=0&limit=500');const creation=changes.changes.find(c=>c.path===docPath&&c.revision===initial.revision)?.changesetId;
 const t1=Date.now(),updated=await request('POST','/api/v1/docs/commit',{session:'ui',lang:'zh',writes:[{path:docPath,body:second,base_revision:initial.revision}]});if(!updated.ok)throw new Error(updated.code);
 await wait(()=>fs.readFileSync(file,'utf8')===second,'E_REMOTE_FILE_SYNC',15000);check('remote HTTP edit reaches desktop filesystem',{elapsedMs:Date.now()-t1});
 await request('POST','/api/v1/docs/revert/'+updated.changeset_id,{session:'ui'});if(creation)await request('POST','/api/v1/docs/revert/'+creation,{session:'ui'});
 await wait(()=>!fs.existsSync(file),'E_TEST_DOC_CLEANUP',15000);check('temporary acceptance doc reverted without data loss',true);
 const chief=(await request('GET','/api/v1/sessions?limit=200')).sessions.filter(s=>s.agentId==='chief'&&s.state!=='archived');if(chief.length!==1)throw new Error('E_CHIEF_DUPLICATE');check('one permanent Chief conversation',chief.length);
 for(const agentId of ['dsh','codex']){
  let sid;
  try{
   const opened=await request('POST','/api/v1/sessions',{deviceId:local,agentId,mode:'new',writes:false});sid=opened.session.id;
   if(!opened.session.cwd)throw new Error('E_DEFAULT_WORKSPACE_MISSING');
   const marker='AA_LIVE_'+randomUUID().replaceAll('-','');
   await request('POST','/api/v1/sessions/'+sid+'/messages',{text:'这是连通性测试。不要使用工具，只回复 '+marker,clientMessageId:randomUUID()});
   await wait(async()=>{const snapshot=await request('GET','/api/v1/sessions/'+sid+'/snapshot');if(snapshot.events.some(e=>e.kind==='exited'||e.kind==='turn_ended'&&e.outcome?.kind==='failed'))throw new Error('E_'+agentId.toUpperCase()+'_TURN_FAILED');return snapshot.events.some(e=>e.kind==='turn_ended')&&snapshot.events.filter(e=>e.kind==='text_delta').map(e=>e.text).join('').includes(marker)},'E_'+agentId.toUpperCase()+'_TURN_TIMEOUT',120000);
   check('real '+agentId+' model turn through core and device',{defaultCwd:true});
  }finally{if(sid)await request('POST','/api/v1/sessions/'+sid+'/archive',{}).catch(()=>{})}
 }
}).catch(e=>{rows.push({name:e.message,status:'FAIL'});console.error('FAIL',e.message);process.exitCode=1}).finally(async()=>{await setup?.shutdown().catch(()=>{});console.table(rows);console.log('TOTAL '+(Date.now()-started)+'ms');app.exit(process.exitCode??0)});
