// Relocatable Chief payload. Built locally; the server only extracts and launches. Own integration.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const platform = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const output = process.argv[2]
const prepared = process.env.AA_DSH_INSTALL
if (!output || !prepared || !existsSync(join(prepared, 'node_modules/@deepseek-ai/dsh/package.json'))) throw new Error('usage: AA_DSH_INSTALL=<pinned DSH install> node agents/runtime/prepare.mjs <new output>')
if (!existsSync(join(prepared, 'node_modules/@deepseek-ai/dsh-llm-deepseek-api-key/package.json'))) throw new Error('pinned install must include @deepseek-ai/dsh-llm-deepseek-api-key@0.2.2-rc.1 (official API route)')
if (existsSync(output)) throw new Error('output must be a new directory')
execFileSync(join(platform, 'node_modules/.bin/tsc'), ['-p', join(platform, 'agents/tsconfig.build.json')], { stdio:'inherit' })
mkdirSync(output, {recursive:true})
cpSync(join(prepared,'node_modules'),join(output,'node_modules'),{recursive:true,dereference:true,filter:p=>!p.includes('/.cache/')&&!p.includes('/.bin/')&&!p.includes('/.git/')})
const target = join(output,'node_modules/@anywhereai/agents')
mkdirSync(target,{recursive:true})
for (const file of ['package.json','cordis.patch.yml','dist']) cpSync(join(platform,'agents',file),join(target,file),{recursive:true})
cpSync(join(platform,'agents/runtime'),join(output,'runtime'),{recursive:true})
const manifest=JSON.parse(readFileSync(join(prepared,'package.json'),'utf8'))
manifest.name='anywhereai-chief-runtime'; manifest.private=true; manifest.dependencies['@anywhereai/agents']='0.1.0'
writeFileSync(join(output,'package.json'),JSON.stringify(manifest,null,2))
if (existsSync(join(prepared, 'package-lock.json'))) cpSync(join(prepared, 'package-lock.json'), join(output, 'package-lock.json'))
const {build}=await import(fileURLToPath(new URL('../../web/node_modules/esbuild/lib/main.js',import.meta.url)))
await build({entryPoints:[join(platform,'agents/runtime/device.mjs')],outfile:join(output,'runtime/device.mjs'),bundle:true,platform:'node',format:'esm',target:'node24',packages:'external',plugins:[{name:'node-entry',setup(b){
  b.onResolve({filter:new RegExp('^@anywhereai/node$')},()=>({path:'device-node',namespace:'aa'}))
  b.onLoad({filter:/.*/,namespace:'aa'},()=>({contents:[['DeviceNode','node.ts'],['DraftEmitter','adapters/emitter.ts'],['fileTokenStore','link/token-store.ts'],['buildDeviceTools','tools.ts']].map(([name,file])=>'export { '+name+' } from '+JSON.stringify(join(platform,'node/src',file))+';').join(';'),loader:'js',resolveDir:platform}))
  b.onResolve({filter:new RegExp('^@anywhereai/protocol$')},()=>({path:join(platform,'packages/protocol/src/index.ts')}))
}}]})
cpSync(realpathSync(join(platform,'node_modules/zod')),join(output,'node_modules/zod'),{recursive:true})
console.log('PASS prepared relocatable Chief runtime; server compilation is unnecessary')
