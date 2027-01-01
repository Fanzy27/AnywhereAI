// Own release packager: build locally, install only pinned runtime dependencies remotely.
import { mkdtempSync, mkdirSync, cpSync, existsSync, lstatSync, readdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs'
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
const assertNoSymlinks = (dir) => {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isSymbolicLink()) throw new Error(`Refusing to stage symlink in flagship plugin: ${full}`)
    if (ent.isDirectory()) assertNoSymlinks(full)
  }
}
for (const pluginName of ['community-git-worktree', 'community-literature']) {
  const srcPlugin = join(platform, 'plugins', pluginName)
  if (!existsSync(srcPlugin) || lstatSync(srcPlugin).isSymbolicLink()) {
    throw new Error(`Missing or symlinked flagship plugin directory: plugins/${pluginName}`)
  }
  const destPlugin = join(root, 'plugins', pluginName)
  mkdirSync(destPlugin, { recursive: true })
  for (const entry of ['manifest.json', 'sidecar.mjs', 'web-dist']) {
    const srcEntry = join(srcPlugin, entry)
    if (!existsSync(srcEntry)) throw new Error(`Missing required flagship plugin asset: plugins/${pluginName}/${entry}`)
    const st = lstatSync(srcEntry)
    if (st.isSymbolicLink()) throw new Error(`Refusing to stage symlinked flagship plugin asset: plugins/${pluginName}/${entry}`)
    if (entry === 'web-dist') {
      if (!st.isDirectory()) throw new Error(`Flagship plugin web-dist must be a directory: plugins/${pluginName}/web-dist`)
      assertNoSymlinks(srcEntry)
    } else if (!st.isFile() || st.size === 0) {
      throw new Error(`Flagship plugin asset must be a non-empty regular file: plugins/${pluginName}/${entry}`)
    }
    cpSync(srcEntry, join(destPlugin, entry), { recursive: true })
  }
}
cpSync(join(platform,'ops/runtime-package.json'),join(root,'package.json'))
cpSync(join(platform,'ops/runtime-package-lock.json'),join(root,'package-lock.json'))
mkdirSync(join(root,'e2e'));cpSync(join(platform,'e2e/remote-core.mjs'),join(root,'e2e/remote-core.mjs'))
if(process.argv.includes('--web'))cpSync(join(platform,'web/dist'),join(root,'web'),{recursive:true})
console.log(root)
