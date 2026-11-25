// Own one-shot desktop provisioning. Uses native safeStorage and real setup APIs.
// Input is a private file supplied locally; never print secrets or put them in argv.
'use strict';
const {app,safeStorage}=require('electron'),fs=require('node:fs'),path=require('node:path');
const {createSetupRuntime}=require('../src/setup.cjs'),{loadNodePackage,nodeDist}=require('../src/dsh-host.cjs');
const input=process.env.AA_SETUP_FILE,dir=process.env.AA_SHELL_DATA;
if(!input||!dir)throw new Error('AA_SETUP_FILE and AA_SHELL_DATA required');
app.setName('AnywhereAI');app.setPath('userData',dir);
let setup;
app.whenReady().then(async()=>{
 const config=JSON.parse(fs.readFileSync(input,'utf8'));
 let manager;
 setup=createSetupRuntime({app,safeStorage,webIndex:path.join(__dirname,'../../web/dist/index.html'),getManager:async()=>{
  if(!manager){const mod=await loadNodePackage(nodeDist(process.resourcesPath,false));manager=mod.createDeviceManager({userDataDir:dir,appVersion:app.getVersion(),platform:process.platform,env:setup.managerEnv,credentialStore:setup.credentials,configuredAgents:setup.configuredAgents})}return manager;
 }});
 await setup.startGateway();
 await setup.connectRemote({url:config.url,clientToken:config.clientToken,pairingCode:config.pairingCode});
 await setup.configureModel(config.model);
 await setup.enableAgents({ids:config.agents});
 const status=await setup.status();
 if(status.mode!=='remote')throw new Error('E_SETUP_FAILED');
 fs.writeFileSync(path.join(dir,'preferences.json'),JSON.stringify({onboardingDone:true,packApplied:true,pack:'general',docLang:'zh',setup:{version:1,step:6,mode:'remote',serverUrl:config.url,selectedAgents:config.agents,modelDeferred:false,agentsDeferred:false,documentTypes:['project','daily','note','tasks','paper','person']}}),{mode:0o600});
 fs.unlinkSync(input);console.log('PASS native encrypted credentials + real model + remote paired device');
}).catch(e=>{console.error(/^E_[A-Z_]+$/.test(e.message)?e.message:'E_PROVISION_FAILED');process.exitCode=1}).finally(async()=>{try{await setup?.shutdown()}catch{}app.exit(process.exitCode??0)});
