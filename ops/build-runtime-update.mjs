// Own incremental payload: update a runtime whose pinned dependencies are already installed.
import {chmodSync,cpSync,mkdirSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {build} from '../web/node_modules/esbuild/lib/main.js'
const platform=fileURLToPath(new URL('../',import.meta.url)),output=resolve(process.argv[2]??'')
if(!process.argv[2]||output===platform)throw new Error('usage: node ops/build-runtime-update.mjs <temporary output>')
mkdirSync(output,{recursive:true});chmodSync(output,0o755);cpSync(join(platform,'agents/runtime'),join(output,'runtime'),{recursive:true})
const target=join(output,'node_modules/@anywhereai/agents');mkdirSync(target,{recursive:true})
for(const f of ['dist','package.json','cordis.patch.yml'])cpSync(join(platform,'agents',f),join(target,f),{recursive:true})
const protoTarget=join(output,'node_modules/@anywhereai/protocol');mkdirSync(protoTarget,{recursive:true})
for(const f of ['dist','package.json'])cpSync(join(platform,'packages/protocol',f),join(protoTarget,f),{recursive:true})
await build({entryPoints:[join(platform,'agents/runtime/device.mjs')],outfile:join(output,'runtime/device.mjs'),bundle:true,platform:'node',format:'esm',target:'node24',packages:'external',plugins:[{name:'device-node-entry',setup(b){
 b.onResolve({filter:/^@anywhereai\/node$/},()=>({path:'node-entry',namespace:'aa'}))
 b.onLoad({filter:/.*/,namespace:'aa'},()=>({contents:[['DeviceNode','node.ts'],['DraftEmitter','adapters/emitter.ts'],['fileTokenStore','link/token-store.ts'],['buildDeviceTools','tools.ts']].map(([name,f])=>'export { '+name+' } from '+JSON.stringify(join(platform,'node/src',f))+';').join('\n'),loader:'js',resolveDir:platform}))
 b.onResolve({filter:/^@anywhereai\/protocol$/},()=>({path:join(platform,'packages/protocol/src/index.ts')}))
}}]})
console.log('PASS built incremental DSH payload; pinned external dependencies must already exist')
