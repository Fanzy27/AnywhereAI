// Isolated tests: no reads from the user's real CLI directories.
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {nativeAgentConfig,materializeNativeConfig}=require('../src/native-agent-config.cjs');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'aa-native-config-'));
try {
 const home=path.join(root,'home'),source=path.join(home,'.codex');fs.mkdirSync(source,{recursive:true});
 assert.equal(nativeAgentConfig(home,'codex').ready,false);
 const config='model_provider="custom"\n[model_providers.custom]\nbase_url="https://example.test/v1"\n';
 fs.writeFileSync(path.join(source,'config.toml'),config);fs.writeFileSync(path.join(source,'auth.json'),JSON.stringify({OPENAI_API_KEY:'isolated-test-key'}));
 const value=nativeAgentConfig(home,'codex');assert.equal(value.ready,true);
 const dest=path.join(root,'app','agents','codex');materializeNativeConfig(dest,value);
 assert.equal(fs.readFileSync(path.join(dest,'config.toml'),'utf8'),config);
 assert.equal(fs.statSync(path.join(dest,'auth.json')).mode&0o777,0o600);
 assert.equal(fs.readFileSync(path.join(source,'config.toml'),'utf8'),config);
 fs.writeFileSync(path.join(source,'auth.json'),'malformed');assert.equal(nativeAgentConfig(home,'codex').ready,false);
 console.log('PASS native CLI configuration isolated import, readiness, permissions, source preserved');
}finally{fs.rmSync(root,{recursive:true,force:true});}
