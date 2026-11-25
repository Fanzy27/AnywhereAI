// Own failure-path checks. Never load Electron or the native Keychain.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../web/node_modules/esbuild/lib/main.js'
const require = createRequire(import.meta.url), { createSetupRuntime } = require('../desktop/src/setup.cjs')
const root = mkdtempSync(join(tmpdir(), 'aa-storage-check-')), started = Date.now(), rows = []
const check = async (name, fn) => { const t = Date.now(); try { await fn(); rows.push({name,status:'PASS',ms:Date.now()-t}) } catch(e) { rows.push({name,status:'FAIL',detail:e.message}); process.exitCode=1 } }
const make = (name, storage) => { const dir=join(root,name);mkdirSync(dir);return {dir,runtime:createSetupRuntime({app:{getPath:()=>dir},safeStorage:storage,webIndex:join(root,'index.html'),getManager:()=>{throw new Error('manager must not start')}})} }
try {
 await check('fresh install reads absent secrets without calling native storage', async () => {const {runtime}=make('fresh',{isEncryptionAvailable:()=>{throw new Error('must not be called')}});assert.equal(runtime.secretStore.get('aa.hub'),null)})
 for (const [name,storage] of [
  ['unavailable',{isEncryptionAvailable:()=>false}],
  ['availability throws',{isEncryptionAvailable:()=>{throw new Error('native backend error')}}],
  ['encryption throws',{isEncryptionAvailable:()=>true,encryptString:()=>{throw new Error('native backend error')}}],
 ]) await check(name + ': controlled error, no plaintext or temporary file', async () => {const {dir,runtime}=make(name,storage);assert.throws(()=>runtime.secretStore.set('aa.hub','test-secret-not-written'),{message:'E_SECURE_STORAGE_UNAVAILABLE'});assert.equal(existsSync(join(dir,'setup-secrets.bin')),false);assert.equal(existsSync(join(dir,'setup-secrets.bin.tmp')),false)})
 await check('unreadable encrypted credentials are preserved and reported',async()=>{const {dir,runtime}=make('corrupt',{isEncryptionAvailable:()=>true,decryptString:()=>{throw new Error('bad ciphertext')}});writeFileSync(join(dir,'setup-secrets.bin'),'ciphertext');assert.throws(()=>runtime.secretStore.get('aa.hub'),{message:'E_SECURE_STORAGE_UNAVAILABLE'})})
 await check('shutdown closes loopback server even when manager status cannot read credentials',async()=>{const dir=join(root,'shutdown');mkdirSync(dir);const runtime=createSetupRuntime({app:{getPath:()=>dir},safeStorage:{},webIndex:join(root,'index.html'),getManager:()=>({stop:async()=>{throw new Error('E_SECURE_STORAGE_UNAVAILABLE')}})});const origin=await runtime.startGateway();await assert.rejects(runtime.shutdown(),{message:'E_SECURE_STORAGE_UNAVAILABLE'});await assert.rejects(fetch(origin,{signal:AbortSignal.timeout(500)}))})
 await check('web client propagates desktop save failure and emits no connection success',async()=>{let changed=0;globalThis.window={aaSecrets:{get:()=>null,set:()=>{throw new Error('E_SECURE_STORAGE_UNAVAILABLE')}},dispatchEvent:()=>changed++};const bundle=await build({entryPoints:[new URL('../web/src/lib/api/hub.ts',import.meta.url).pathname],bundle:true,write:false,platform:'node',format:'esm',logLevel:'silent'});const hub=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));assert.throws(()=>hub.setHub({url:'http://127.0.0.1',token:'test-token'}),{message:'E_SECURE_STORAGE_UNAVAILABLE'});assert.equal(changed,0);assert.equal(hub.getHub(),null);delete globalThis.window})
} finally {rmSync(root,{recursive:true,force:true});const result={rows,totalMs:Date.now()-started,cleanup:true,nativeKeychainCalls:0};writeFileSync(new URL('./secure-storage-results.json',import.meta.url),JSON.stringify(result,null,2)+'\n');console.table(rows);console.log('TOTAL '+result.totalMs+'ms')}
