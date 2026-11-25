// Repair an existing installation using its encrypted state. No secrets in argv/output.
'use strict';
const {app,safeStorage}=require('electron'),fs=require('node:fs'),path=require('node:path');
const {createSetupRuntime}=require('../src/setup.cjs'),{loadNodePackage,nodeDist}=require('../src/dsh-host.cjs');
if(!process.env.AA_SHELL_DATA)throw new Error('AA_SHELL_DATA is required');
app.setName('AnywhereAI');app.setPath('userData',process.env.AA_SHELL_DATA);
let setup;
app.whenReady().then(async()=>{
 let manager;
 setup=createSetupRuntime({app,safeStorage,webIndex:path.join(__dirname,'../../web/dist/index.html'),getManager:async()=>{
  if(!manager){const mod=await loadNodePackage(nodeDist(process.resourcesPath,false));manager=mod.createDeviceManager({userDataDir:app.getPath('userData'),appVersion:app.getVersion(),platform:process.platform,env:setup.managerEnv,credentialStore:setup.credentials,configuredAgents:setup.configuredAgents,...(setup.vaultSync?{vaultSync:setup.vaultSync}:{})});}return manager;
 }});
 await setup.restoreAdapters();await setup.startGateway();const status=await setup.status();
 if(!status.hub||!status.model?.configured)throw new Error('E_SETUP_INCOMPLETE');
 const scans=await setup.scanAgents(),selected=scans.filter(a=>a.installed).map(a=>a.id);
 await setup.enableAgents({ids:selected});
 const fresh=await setup.status();const response=await fetch(fresh.hub.url+'/api/v1/docs/sync',{headers:{authorization:'Bearer '+fresh.hub.token}});
 if(!response.ok)throw new Error('E_DOC_SYNC_UNAVAILABLE');
 const docs=await response.json();
 const file=path.join(app.getPath('userData'),'preferences.json'),prefs=JSON.parse(fs.readFileSync(file,'utf8'));
 prefs.setup={...prefs.setup,version:2,selectedAgents:selected,step:docs.docs.length?6:5};prefs.onboardingDone=docs.docs.length>0;
 fs.writeFileSync(file+'.tmp',JSON.stringify(prefs),{mode:0o600});fs.renameSync(file+'.tmp',file);
 console.log(JSON.stringify({mode:fresh.mode,deviceOnline:manager.status().state==='online',agents:(await setup.scanAgents()).map(a=>({id:a.id,installed:a.installed,selected:a.selected,readiness:a.readiness})),documents:docs.docs.length,initializationComplete:prefs.onboardingDone}));
}).catch(e=>{console.error(/^E_[A-Z_]+$/.test(e.message)?e.message:'E_REPAIR_FAILED');process.exitCode=1}).finally(async()=>{try{await setup?.shutdown()}catch{}app.exit(process.exitCode??0)});
