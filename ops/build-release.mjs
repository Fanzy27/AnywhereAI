// Own release packager: build locally, install only pinned runtime dependencies remotely.
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const platform=fileURLToPath(new URL('../',import.meta.url))
const root=mkdtempSync(join(tmpdir(),'aa-release-'))
chmodSync(root,0o755)
const packages=join(root,'packages');mkdirSync(packages)
for(const [name,relative]of [['core','server/core'],['docs','packages/docs'],['protocol','packages/protocol']]) {
  const dest=join(packages,name);mkdirSync(dest)
  cpSync(join(platform,relative,'dist'),join(dest,'dist'),{recursive:true})
  const manifest=JSON.parse(readFileSync(join(platform,relative,'package.json'),'utf8'))
  delete manifest.devDependencies;delete manifest.scripts;delete manifest.optionalDependencies
  writeFileSync(join(dest,'package.json'),JSON.stringify(manifest,null,2)+'\n')
  if(name==='core')cpSync(join(platform,relative,'migrations'),join(dest,'migrations'),{recursive:true})
}
cpSync(join(platform,'ops/runtime-package.json'),join(root,'package.json'))
cpSync(join(platform,'ops/runtime-package-lock.json'),join(root,'package-lock.json'))
mkdirSync(join(root,'e2e'));cpSync(join(platform,'e2e/remote-core.mjs'),join(root,'e2e/remote-core.mjs'))
if(process.argv.includes('--web'))cpSync(join(platform,'web/dist'),join(root,'web'),{recursive:true})
console.log(root)
