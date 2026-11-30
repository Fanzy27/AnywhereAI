// Relocatable Chief payload. Built locally; the server only extracts and launches. Own integration.
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const platform = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const rawArgs = process.argv.slice(2)
let output = ''
let targetPlatform = process.env.AA_TARGET_PLATFORM || process.platform
let targetArch = process.env.AA_TARGET_ARCH || process.arch
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i]
  if (a === '--target' && rawArgs[i + 1]) {
    const [osPart, archPart] = rawArgs[++i].split('-')
    if (osPart && archPart) { targetPlatform = osPart; targetArch = archPart }
  } else if (a.startsWith('--target=')) {
    const [osPart, archPart] = a.slice(9).split('-')
    if (osPart && archPart) { targetPlatform = osPart; targetArch = archPart }
  } else if (!output) {
    output = a
  }
}
const prepared = process.env.AA_DSH_INSTALL
if (!output || !prepared || !existsSync(join(prepared, 'node_modules/@deepseek-ai/dsh/package.json'))) throw new Error('usage: AA_DSH_INSTALL=<pinned DSH install> node agents/runtime/prepare.mjs <new output> [--target linux-x64|linux-arm64]')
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
// Ensure target-platform @vscode/ripgrep binary is bundled (critical when building a Linux Chief payload on macOS).
const rgMetaPath = join(output, 'node_modules/@vscode/ripgrep/package.json')
if (existsSync(rgMetaPath)) {
  const rgVersion = JSON.parse(readFileSync(rgMetaPath, 'utf8')).version
  const rgPkgName = `ripgrep-${targetPlatform}-${targetArch}`
  const rgBinName = targetPlatform === 'win32' ? 'rg.exe' : 'rg'
  const rgPkgDir = join(output, 'node_modules/@vscode', rgPkgName)
  const rgBinPath = join(rgPkgDir, 'bin', rgBinName)
  if (!existsSync(rgBinPath) && rgVersion) {
    const stage = mkdtempSync(join(tmpdir(), 'aa-rg-pack-'))
    try {
      const packed = execFileSync('npm', ['pack', `@vscode/${rgPkgName}@${rgVersion}`, '--silent'], { cwd: stage, encoding: 'utf8' }).trim().split(/\r?\n/).pop()
      if (packed) {
        mkdirSync(rgPkgDir, { recursive: true })
        execFileSync('tar', ['-xzf', join(stage, packed), '-C', rgPkgDir, '--strip-components=1'], { stdio: 'pipe' })
      }
    } catch (error) {
      console.warn(`WARN: could not bundle @vscode/${rgPkgName}@${rgVersion} (${error instanceof Error ? error.message : String(error)}); runtime fallback will be used if rg is absent`)
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  }
  if (existsSync(rgBinPath) && targetPlatform !== 'win32') chmodSync(rgBinPath, 0o755)
}
console.log(`PASS prepared relocatable Chief runtime (${targetPlatform}-${targetArch}); server compilation is unnecessary`)
